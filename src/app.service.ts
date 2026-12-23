import {
  Injectable,
  Logger,
  HttpException,
  HttpStatus,
  OnModuleInit,
} from '@nestjs/common';
import {
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  mkdirSync,
} from 'fs';
import { join } from 'path';
import { randomBytes } from 'crypto';
import { assertCreditsPassword } from './credits-password';
import { BillingService } from './billing/billing.service';
import {
  AutoTopupState,
  autoTopupState,
  CreditsService,
  FREE_STORY_OWNER,
} from './credits/credits.service';
import { freeDailyLimit, freeStoryLimit } from './credits/free-story';
import { priceOf, serviceFeeRate } from './credits/service-fee';
import { PricingService, TokenUsage } from './pricing/pricing.service';

interface Message {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface Step {
  desc: string;
  options: string[];
  action: string;
}

export type Difficulty = 'easy' | 'hard' | 'super-hard';

export const DIFFICULTIES: Difficulty[] = ['easy', 'hard', 'super-hard'];

export const ENDING_ACTIONS = ['death', 'victory'];

const ENDING_RULE = `- A nextStep can end the adventure: set its action to "death" if the choice gets the player killed or irreversibly defeated, or "victory" if it fulfils the story's goal. An ending's "desc" narrates the conclusion and its "options" MUST be an empty array []`;

const DIFFICULTY_RULES: Record<Difficulty, string> = {
  easy: `- The player can NEVER die or be defeated: NO nextStep may have action "death"
- Bad choices lead to setbacks, detours or complications, never to an ending
- Resources, allies and clues are plentiful; the story forgives mistakes
- Most paths can eventually lead to "victory"`,
  hard: `- At most ONE of the 3 nextSteps may have action "death"
- Danger is always foreshadowed: an attentive reader can spot the deadly option from the "desc"
- Resources, allies and clues are limited; careless choices have lasting consequences
- Reaching "victory" requires several good choices in a row`,
  'super-hard': `- Up to TWO of the 3 nextSteps may have action "death"
- Warnings are subtle or misleading: the safest-looking option is not always safe
- Resources, allies and clues are scarce; mistakes compound and are rarely recoverable
- Reaching "victory" requires a consistent run of sharp, well-informed choices`,
};

const MAX_DEATHS: Record<Difficulty, number> = {
  easy: 0,
  hard: 1,
  'super-hard': 2,
};

export type TextLength = 'normal' | 'short';

export const TEXT_LENGTHS: TextLength[] = ['normal', 'short'];

export const SHORT_DESC_MAX = 980;

const TEXT_LENGTH_RULES: Record<TextLength, string> = {
  normal: '',
  short: `\n\n## Text length: short
- Every "desc" MUST be at most ${SHORT_DESC_MAX} characters, spaces and punctuation included
- Favour a few vivid sentences over long descriptions`,
};

const MODEL = 'claude-sonnet-5-5';

const roundEur = (amount: number): number => parseFloat(amount.toFixed(6));

export interface Player {
  name: string;
  info?: string;
}

export interface Game {
  id: string;
  story: string;
  language: string;
  previously: string;
  currentStep: Step;
  nextSteps: Step[];
  players?: Player[];
  difficulty?: Difficulty;
  textLength?: TextLength;
  spent?: number;
}

export interface ModelsResponse {
  result: string;
  data: unknown[];
}

interface CostEntry {
  gameId: string;
  timestamp: string;
  costEuro: number;
}

interface CostsData {
  requests: CostEntry[];
  total: number;
}

export interface StoryData {
  slug: string;
  title: string;
  content: string;
  homepage_display: unknown;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  sessions?: number;
  requests?: number;
  credits?: number;
  ownerAddress?: string;
}

export interface Me {
  address: string;
  balance: number;
  stories: { slug: string; title: string; spent: number; free: boolean }[];
  freeStory: { slug: string; spent: number; limit: number } | null;
  autoTopup: AutoTopupState | null;
}

type LegacyStoryData = StoryData & { creatorAddress?: string };

// What a story without a credits key held before balances moved to owners
const LEGACY_STORY_CREDITS = 100;

const PROTECTED_STORY_FIELDS: readonly string[] = [
  'ownerAddress',
  'credits',
  'sessions',
  'requests',
  'created_at',
];

@Injectable()
export class AppService implements OnModuleInit {
  private readonly logger = new Logger(AppService.name);
  private readonly baseUrl = `https://api.infomaniak.com/1/ai/${process.env.INFOMANIAK_PRODUCT_ID}/openai/chat/completions`;
  private readonly gamesDir = join(process.cwd(), 'games');
  private readonly costsFilePath = join(process.cwd(), 'costs.json');
  private readonly serviceFeeRate = serviceFeeRate(
    process.env.SERVICE_FEE_RATE,
    (message) => this.logger.warn(message),
  );
  private readonly freeStoryLimit = freeStoryLimit(
    process.env.FREE_STORY_LIMIT,
    (message) => this.logger.warn(message),
  );
  private readonly freeDailyLimit = freeDailyLimit(
    process.env.FREE_DAILY_LIMIT,
    (message) => this.logger.warn(message),
  );

  constructor(
    private readonly pricingService: PricingService,
    private readonly creditsService: CreditsService,
    private readonly billingService: BillingService,
  ) {}

  onModuleInit() {
    if (!existsSync(this.gamesDir)) {
      this.logger.log('games directory not found, creating it');
      mkdirSync(this.gamesDir, { recursive: true });
    }
    const storiesPath = join(process.cwd(), 'stories', 'stories.json');
    if (existsSync(storiesPath)) {
      const stories = JSON.parse(
        readFileSync(storiesPath, 'utf-8'),
      ) as LegacyStoryData[];
      this.renameCreatorAddresses(storiesPath, stories);
      this.moveStoryBalances(stories);
      this.skipFreeStories(stories);
    }
  }

  // Stories created before the rename store their owner as creatorAddress
  private renameCreatorAddresses(
    storiesPath: string,
    stories: LegacyStoryData[],
  ): void {
    const legacy = stories.filter((story) => 'creatorAddress' in story);
    if (legacy.length === 0) {
      return;
    }
    for (const story of legacy) {
      story.ownerAddress ??= story.creatorAddress;
      delete story.creatorAddress;
    }
    writeFileSync(storiesPath, JSON.stringify(stories, null, 4), 'utf-8');
    this.logger.log(
      `Renamed creatorAddress to ownerAddress on ${legacy.length} stories`,
    );
  }

  // Stories with an ownerAddress and no credits key were created after
  // balances moved to owners, so they have no story credits of their own
  private legacyCredits(story: StoryData): number | null {
    return story.credits ?? (story.ownerAddress ? null : LEGACY_STORY_CREDITS);
  }

  // Moves each story's balance to its owner, once
  private moveStoryBalances(stories: StoryData[]): void {
    const ownerless: string[] = [];
    for (const story of stories) {
      const owner = this.ownerOf(story);
      if (!owner) {
        ownerless.push(story.slug);
        continue;
      }
      const moved = this.creditsService.moveStoryBalance(
        story.slug,
        owner,
        this.legacyCredits(story),
      );
      if (moved !== 0) {
        this.logger.log(`Moved €${moved} from story ${story.slug} to ${owner}`);
      }
    }
    if (ownerless.length > 0) {
      this.logger.warn(
        `DEFAULT_OWNER_ADDRESS is not set: ${ownerless.length} stories without an ownerAddress keep their balance and can't be played`,
      );
    }
  }

  // Owners who already have stories don't get a free one
  private skipFreeStories(stories: StoryData[]): void {
    const owners = new Set(
      stories
        .map((story) => this.ownerOf(story))
        .filter((owner) => owner !== null),
    );
    this.creditsService.skipFreeStories([...owners]);
  }

  private generateGameId(): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let id = '';
    const bytes = randomBytes(8);
    for (let i = 0; i < 8; i++) {
      id += chars[bytes[i] % chars.length];
    }
    return id;
  }

  private getFirstStepText(language: string): string {
    const translations: Record<string, string> = {
      en: 'First step.',
      zh: '第一步。',
      hi: 'पहला कदम।',
      es: 'Primer paso.',
      fr: 'Première étape.',
      ar: 'الخطوة الأولى.',
      bn: 'প্রথম ধাপ।',
      ru: 'Первый шаг.',
      pt: 'Primeiro passo.',
      ur: 'پہلا قدم۔',
    };
    return translations[language] || 'Première étape.';
  }

  private readCosts(): CostsData {
    try {
      if (!existsSync(this.costsFilePath)) {
        return { requests: [], total: 0 };
      }
      const data = readFileSync(this.costsFilePath, 'utf-8');
      return JSON.parse(data) as CostsData;
    } catch (error) {
      this.logger.error(
        `Failed to read costs file: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      return { requests: [], total: 0 };
    }
  }

  // based on https://www.infomaniak.com/en/hosting/ai-services/prices
  private writeCost(gameId: string, costEuro: number): void {
    try {
      const costsData = this.readCosts();
      const roundedCost = parseFloat(costEuro.toFixed(5));
      const newEntry: CostEntry = {
        gameId,
        timestamp: new Date().toISOString(),
        costEuro: roundedCost,
      };
      costsData.requests.push(newEntry);
      costsData.total = parseFloat(
        costsData.requests
          .reduce((sum, entry) => sum + entry.costEuro, 0)
          .toFixed(5),
      );
      writeFileSync(
        this.costsFilePath,
        JSON.stringify(costsData, null, 2),
        'utf-8',
      );
      this.logger.debug(
        `Cost entry written: ${gameId} - €${roundedCost.toFixed(5)}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to write cost entry: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  private ownerOf(story: StoryData): string | null {
    const owner = story.ownerAddress ?? process.env.DEFAULT_OWNER_ADDRESS;
    return owner ? owner.toLowerCase() : null;
  }

  // Returns the owner to charge, opening a new owner at 0
  private assertCredits(owner: string | null, slug?: string): string {
    const credits = owner === null ? 0 : this.creditsService.open(owner, 0);
    if (owner !== null && credits <= 0) {
      this.billingService.checkAutoTopup(owner);
    }
    if (owner === null || credits <= 0) {
      this.logger.warn(
        `${owner ?? `Story ${slug}`} is out of credits (€${credits})`,
      );
      throw new HttpException(
        'Not enough credits',
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
    return owner;
  }

  private freeDayOver(): boolean {
    return this.creditsService.freeSpentToday() >= this.freeDailyLimit;
  }

  private assertFreeDay(): void {
    if (this.freeDayOver()) {
      this.logger.warn(
        `Free spend reached FREE_DAILY_LIMIT today (€${this.freeDailyLimit})`,
      );
      throw new HttpException(
        'Too many people got their free credits today: please retry tomorrow!',
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
  }

  // What the platform would still pay for the owner today, in EUR
  private freeAllowance(owner: string): number {
    if (this.freeDayOver()) {
      return 0;
    }
    if (this.creditsService.canClaimFreeStory(owner)) {
      return this.freeStoryLimit;
    }
    const story = this.creditsService.freeStory(owner);
    if (story === null) {
      return 0;
    }
    const left =
      this.freeStoryLimit - this.creditsService.freeStorySpent(story);
    return Math.max(0, roundEur(left));
  }

  // Returns who pays for a request on the story: the platform for its
  // owner's free story until its total price reaches FREE_STORY_LIMIT and
  // while the day's free spend is under FREE_DAILY_LIMIT, the owner otherwise.
  // Past FREE_STORY_LIMIT, the free story is billed to its owner's credits,
  // so a top-up lets its games go on.
  private payerOf(story: StoryData): { owner: string; free: boolean } {
    const owner = this.ownerOf(story);
    if (owner === null || this.creditsService.freeStory(owner) !== story.slug) {
      return { owner: this.assertCredits(owner, story.slug), free: false };
    }
    const spent = this.creditsService.freeStorySpent(story.slug);
    if (spent >= this.freeStoryLimit) {
      this.logger.log(
        `Free story ${story.slug} reached its limit (€${spent} of €${this.freeStoryLimit}): billing ${owner}`,
      );
      return { owner: this.assertCredits(owner, story.slug), free: false };
    }
    this.assertFreeDay();
    return { owner, free: true };
  }

  private priceFor(cost: number): number {
    return roundEur(priceOf(cost, this.serviceFeeRate));
  }

  // A free story's requests are charged to FREE_STORY_OWNER instead
  private chargeOwner(
    owner: string,
    cost: number,
    story?: string,
    gameId?: string,
    free = false,
  ): void {
    const price = this.priceFor(cost);
    const entry = {
      story,
      game: gameId,
      llmCost: roundEur(cost),
      amount: price,
    };
    try {
      if (free) {
        this.creditsService.chargeFreeStory(entry);
        this.logger.debug(
          `Charged €${price} (LLM cost €${roundEur(cost)}) to ${FREE_STORY_OWNER} for ${owner}'s free story ${story}`,
        );
        return;
      }
      const credits = this.creditsService.charge(owner, entry);
      this.logger.debug(
        `Charged €${price} (LLM cost €${roundEur(cost)}) to ${owner} for story ${story}, credits left: €${credits}`,
      );
      this.billingService.checkAutoTopup(owner);
    } catch (error) {
      this.logger.error(
        `Failed to charge ${owner} for story ${story}: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
    }
  }

  private readGame(gameId: string): Game | null {
    try {
      const gamePath = join(this.gamesDir, `${gameId}.json`);
      if (!existsSync(gamePath)) {
        return null;
      }
      const data = readFileSync(gamePath, 'utf-8');
      return JSON.parse(data) as Game;
    } catch (error) {
      this.logger.error(
        `Failed to read game ${gameId}: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      return null;
    }
  }

  private getAllGameIds(): string[] {
    try {
      if (!existsSync(this.gamesDir)) {
        return [];
      }
      const files = readdirSync(this.gamesDir);
      return files
        .filter((file) => file.endsWith('.json'))
        .map((file) => file.replace('.json', ''));
    } catch (error) {
      this.logger.error(
        `Failed to read games directory: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      return [];
    }
  }

  private writeGame(game: Game): void {
    try {
      const gamePath = join(this.gamesDir, `${game.id}.json`);
      writeFileSync(gamePath, JSON.stringify(game, null, 4), 'utf-8');
    } catch (error) {
      this.logger.error(
        `Failed to write game ${game.id}: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      throw new HttpException(
        'Failed to save game data',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  private isEnding(step: Step): boolean {
    return ENDING_ACTIONS.includes(step.action);
  }

  private normalizeSteps(steps: Step[]): Step[] {
    return steps.map((step) =>
      this.isEnding(step) ? { ...step, options: [] } : step,
    );
  }

  async start(
    story: string = 'montpellier',
    language: string = 'fr',
    players?: Partial<Player>[],
    difficulty: Difficulty = 'easy',
    textLength: TextLength = 'normal',
  ): Promise<Game> {
    this.logger.log(
      `Starting new game with story: ${story} (difficulty: ${difficulty}, text length: ${textLength})`,
    );

    // Load story content from stories.json
    let storyContent: string;
    let storyData: StoryData;
    try {
      const storiesPath = join(process.cwd(), 'stories', 'stories.json');
      const storiesData = JSON.parse(
        readFileSync(storiesPath, 'utf-8'),
      ) as StoryData[];
      const storyObj = storiesData.find((s) => s.slug === story);

      if (!storyObj) {
        throw new Error(`Story with slug "${story}" not found`);
      }

      storyContent = storyObj.content;
      storyData = storyObj;
      this.logger.log(`Story content loaded from ${story}`);
    } catch (error) {
      this.logger.error(
        `Failed to load story content: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      throw new HttpException(
        'Story file not found',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
    const { owner, free } = this.payerOf(storyData);

    // Use prompt caching for static story instructions (cache_control)
    const cachedStoryInstructions = `# INSTRUCTIONS FOR THE MULTILINGUAL ADVENTURE

${storyContent}

**CRITICAL DESCRIPTION RULES:**
- The "desc" field must ONLY contain narrative description and storytelling
- Keep descriptions purely narrative and immersive
- The reader should understand what choice to make from the story context alone
- Present information and choices naturally within the narrative flow

**CRITICAL LANGUAGE INSTRUCTION:**
- Respond ENTIRELY in the language with ISO 639-1 code: ${language}
- ALL text in the JSON (descriptions, options, dialogue) must be in this language
- Maintain cultural authenticity while making it accessible to speakers of this language

**PATH DIVERGENCE REQUIREMENTS:**
- Each of the 3 paths MUST be EXTREMELY DIFFERENT from each other
- Different settings/locations: Each path should take place in different locations or environments
- Different characters: Each path should introduce unique NPCs that don't appear in other paths
- Different themes/tones: Each path should have a distinct emotional tone (adventure vs. danger vs. mystery vs. diplomacy, etc.)
- Mutually exclusive events: Choosing one path should lock out the events/opportunities from other paths
- Different consequences: Each path leads to fundamentally different outcomes, not just variations
- Different skills/resources: Each path should involve different abilities, tools, or knowledge`;

    const validPlayers = (players || [])
      .filter((p): p is Player => Boolean(p?.name?.trim()))
      .map((p) => ({
        name: p.name.trim(),
        ...(p.info?.trim() ? { info: p.info.trim() } : {}),
      }));
    const isSoloPlayer = validPlayers.length === 1;
    const playersSection =
      validPlayers.length > 0
        ? `\n\n## Player${validPlayers.length > 1 ? 's' : ''} (protagonist${validPlayers.length > 1 ? 's' : ''} of this adventure)
${validPlayers
  .map((p) => (p.info ? `- ${p.name}: ${p.info}` : `- ${p.name}`))
  .join('\n')}

**PLAYER INTEGRATION:**
${
  isSoloPlayer
    ? `- This is a solo choose-your-own-adventure: write "desc" and "options" in second person ("you") as the default narrative voice for the player's actions, thoughts, and senses.
- Mention ${validPlayers[0].name} by name occasionally — e.g. when an NPC addresses them, or for emphasis at a key moment — roughly once every few beats. Don't use their name in every sentence, and don't drop "you" as the default.`
    : `- The pronoun "you" is FORBIDDEN in "desc" and "options" — always use the player's name instead (e.g. "Julien notices a shadow" and "Julien decides to...", never "You notice a shadow" or "You decide to..."), since "you" would be ambiguous with more than one player.
- Write this as a shared party adventure: the group acts together, but give each named player at least one distinct beat, reaction, or decision point.`
}
- If a player has additional info (trait, background, fear, skill, role, etc.), let it meaningfully shape the narrative: how NPCs react to them, which options are open to them, or how situations specifically affect them because of it.`
        : '';

    const playerNameReminder =
      validPlayers.length === 0
        ? ''
        : isSoloPlayer
          ? `\n- Default to "you" for ${validPlayers[0].name}'s actions/thoughts/senses in "desc" and "options"; mention their name only occasionally, not in every sentence`
          : `\n- CRITICAL: never write "you" — use ${validPlayers
              .map((p) => p.name)
              .join(
                ' and ',
              )} by name in every sentence of "desc" and "options" that refers to the player(s)`;

    const systemPrompt = `${cachedStoryInstructions}${playersSection}

## Difficulty: ${difficulty}
${DIFFICULTY_RULES[difficulty]}${TEXT_LENGTH_RULES[textLength]}

## Your Task
Generate the initial state of the adventure as a JSON response with:
1. A "currentStep" field: The starting situation with description, 3 initial options, and action
2. A "nextSteps" field: An array of 3 possible future steps (one for each option in currentStep)

**Response Format (ONLY JSON, no markdown):**
{
  "currentStep": {
    "desc": "Description of the starting situation",
    "options": ["Option 1", "Option 2", "Option 3"],
    "action": "start"
  },
  "nextSteps": [
    {
      "desc": "What happens if option 1 is chosen",
      "options": ["Next Option 1", "Next Option 2", "Next Option 3"],
      "action": "continue"
    },
    {
      "desc": "What happens if option 2 is chosen",
      "options": ["Next Option 1", "Next Option 2", "Next Option 3"],
      "action": "continue"
    },
    {
      "desc": "What happens if option 3 is chosen",
      "options": ["Next Option 1", "Next Option 2", "Next Option 3"],
      "action": "continue"
    }
  ]
}

**IMPORTANT:**
- Return ONLY the JSON object, no markdown code blocks
- Each nextStep should meaningfully correspond to its option in currentStep
- Set action to "start" for the initial step
${ENDING_RULE}${playerNameReminder}`;

    try {
      const { aiResponse, cost: totalCost } = await this.generateSteps<{
        currentStep: Step;
        nextSteps: Step[];
      }>(
        cachedStoryInstructions,
        systemPrompt,
        'Initialize the adventure',
        'start',
        difficulty,
        textLength,
      );

      const newGame: Game = {
        id: this.generateGameId(),
        story,
        language,
        previously:
          language === 'en' ? 'First step.' : this.getFirstStepText(language),
        currentStep: aiResponse.currentStep,
        nextSteps: this.normalizeSteps(aiResponse.nextSteps),
        players: validPlayers,
        difficulty,
        textLength,
        spent: this.priceFor(totalCost),
      };

      this.writeGame(newGame);
      this.writeCost(newGame.id, totalCost);
      this.chargeOwner(owner, totalCost, story, newGame.id, free);

      this.logger.log(`Created new game with ID: ${newGame.id}`);
      return newGame;
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.error(
        `Unexpected error in start: ${error instanceof Error ? error.message : 'Unknown error'}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new HttpException(
        'Internal server error while initializing game',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  private async generate<T extends { nextSteps: Step[] }>(
    cachedStoryInstructions: string,
    systemPrompt: string,
    userMessage: string,
    context: string,
  ): Promise<{ aiResponse: T; cost: number }> {
    const messages: Message[] = [
      {
        role: 'system',
        content: systemPrompt,
      },
      {
        role: 'user',
        content: userMessage,
      },
    ];

    const totalPromptChars = messages.reduce(
      (sum, msg) => sum + msg.content.length,
      0,
    );
    this.logger.debug(`Calling Anthropic API`);
    this.logger.debug(`Total prompt characters: ${totalPromptChars}`);

    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY || '',
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 4096,
        thinking: { type: 'between_tools' },
        // Use prompt caching: split system prompt into cacheable and dynamic parts
        system: [
          {
            type: 'text',
            text: cachedStoryInstructions,
            cache_control: { type: 'ephemeral' },
          },
          {
            type: 'text',
            text: systemPrompt.replace(cachedStoryInstructions, '').trim(),
          },
        ],
        messages: messages.slice(1).map((m) => ({
          role: m.role as 'user' | 'assistant',
          content: m.content,
        })),
      }),
    });

    if (!response.ok) {
      const errorBody = await response.text();
      this.logger.error(
        `Anthropic API error: ${response.status} ${response.statusText} - ${errorBody}`,
        context,
      );
      throw new HttpException(
        {
          statusCode: response.status,
          message: 'Failed to get AI response',
          error: errorBody,
        },
        response.status >= 500 ? HttpStatus.BAD_GATEWAY : response.status,
      );
    }

    const data = (await response.json()) as {
      content: { type: string; text: string }[];
      usage?: {
        input_tokens: number;
        output_tokens: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
      };
    };

    let totalCost = 0;
    if (data.usage) {
      const cacheWrite = data.usage.cache_creation_input_tokens || 0;
      const cacheRead = data.usage.cache_read_input_tokens || 0;
      const regularInput = data.usage.input_tokens; // Already excludes cached tokens

      totalCost = this.pricingService.costEur(MODEL, data.usage);
      const rates = this.pricingService.getRates(MODEL);
      const savings = this.pricingService.toEur(
        (cacheRead / 1_000_000) * (rates.input - rates.cacheRead),
      );

      this.logger.log(
        `API Usage - Regular: ${regularInput}, CacheWrite: ${cacheWrite}, CacheRead: ${cacheRead}, Output: ${data.usage.output_tokens} | ` +
          `Cost: €${totalCost.toFixed(6)} (savings: €${savings.toFixed(6)})`,
      );
    }

    if (!data.content || data.content.length === 0) {
      this.logger.error('Invalid API response: no content returned', context);
      throw new HttpException(
        'Invalid response from AI service',
        HttpStatus.BAD_GATEWAY,
      );
    }

    const assistantMessage = data.content[0]?.text ?? '';

    if (!assistantMessage) {
      this.logger.warn('Empty assistant message in API response');
      throw new HttpException(
        'Empty response from AI service',
        HttpStatus.BAD_GATEWAY,
      );
    }

    this.logger.log(
      `Successfully received AI response (${assistantMessage.length} chars)`,
    );

    // Strip markdown code blocks if present
    let jsonString = assistantMessage.trim();
    if (jsonString.startsWith('```')) {
      jsonString = jsonString
        .replace(/^```(?:json)?\n/, '')
        .replace(/\n```$/, '');
    }

    // Parse the AI response
    let aiResponse: T;
    try {
      aiResponse = JSON.parse(jsonString) as T;
    } catch (parseError) {
      this.logger.error(
        `Failed to parse AI response: ${parseError instanceof Error ? parseError.message : 'Unknown error'}`,
      );
      this.logger.debug(`AI response was: ${assistantMessage}`);
      throw new HttpException(
        'Invalid JSON response from AI service',
        HttpStatus.BAD_GATEWAY,
      );
    }

    return { aiResponse, cost: totalCost };
  }

  private difficultyViolation(
    steps: Step[],
    difficulty: Difficulty,
  ): string | null {
    const deaths = (steps ?? []).filter((s) => s.action === 'death').length;
    const max = MAX_DEATHS[difficulty];
    return deaths > max
      ? `${deaths} nextSteps have action "death" but at most ${max} allowed on ${difficulty}`
      : null;
  }

  private textLengthViolation(
    steps: Step[],
    textLength: TextLength,
  ): string | null {
    if (textLength !== 'short') {
      return null;
    }
    const lengths = steps
      .map((s) => s?.desc?.length ?? 0)
      .filter((length) => length > SHORT_DESC_MAX);
    return lengths.length > 0
      ? `${lengths.length} "desc" fields exceed ${SHORT_DESC_MAX} characters (${lengths.join(', ')})`
      : null;
  }

  private stepsViolation(
    response: { currentStep?: Step; nextSteps: Step[] },
    difficulty: Difficulty,
    textLength: TextLength,
  ): string | null {
    const steps = [response.currentStep, ...(response.nextSteps ?? [])].filter(
      (s): s is Step => !!s,
    );
    const violations = [
      this.difficultyViolation(response.nextSteps, difficulty),
      this.textLengthViolation(steps, textLength),
    ].filter((v): v is string => !!v);
    return violations.length > 0 ? violations.join('; ') : null;
  }

  // Cuts at the last sentence end that fits, or the last space as a fallback
  private truncateDesc(desc: string): string {
    if (desc.length <= SHORT_DESC_MAX) {
      return desc;
    }
    const head = desc.slice(0, SHORT_DESC_MAX);
    const sentenceEnd = Math.max(
      head.lastIndexOf('. '),
      head.lastIndexOf('! '),
      head.lastIndexOf('? '),
      head.lastIndexOf('… '),
    );
    if (sentenceEnd > 0) {
      return head.slice(0, sentenceEnd + 1);
    }
    const lastSpace = head.lastIndexOf(' ');
    return lastSpace > 0 ? `${head.slice(0, lastSpace - 1)}…` : head;
  }

  private enforceTextLength<
    T extends { currentStep?: Step; nextSteps: Step[] },
  >(response: T, textLength: TextLength): T {
    if (textLength !== 'short') {
      return response;
    }
    const truncate = (step: Step): Step => ({
      ...step,
      desc: this.truncateDesc(step.desc ?? ''),
    });
    return {
      ...response,
      ...(response.currentStep && {
        currentStep: truncate(response.currentStep),
      }),
      nextSteps: (response.nextSteps ?? []).map(truncate),
    };
  }

  // Regenerates once when the model ignores the difficulty or length limits
  private async generateSteps<
    T extends { currentStep?: Step; nextSteps: Step[] },
  >(
    cachedStoryInstructions: string,
    systemPrompt: string,
    userMessage: string,
    context: string,
    difficulty: Difficulty,
    textLength: TextLength,
  ): Promise<{ aiResponse: T; cost: number }> {
    const first = await this.generate<T>(
      cachedStoryInstructions,
      systemPrompt,
      userMessage,
      context,
    );
    const violation = this.stepsViolation(
      first.aiResponse,
      difficulty,
      textLength,
    );
    if (!violation) {
      return first;
    }

    this.logger.warn(`Rule violation in ${context}, retrying: ${violation}`);
    const retry = await this.generate<T>(
      cachedStoryInstructions,
      systemPrompt,
      `${userMessage}\n\nYour previous answer broke the rules: ${violation}. Regenerate the full JSON respecting them.`,
      context,
    );
    const retryViolation = this.stepsViolation(
      retry.aiResponse,
      difficulty,
      textLength,
    );
    if (retryViolation) {
      this.logger.warn(
        `Rule violation persists in ${context}, accepting: ${retryViolation}`,
      );
    }

    return {
      aiResponse: this.enforceTextLength(retry.aiResponse, textLength),
      cost: first.cost + retry.cost,
    };
  }

  private getGame(gameId: string): Game {
    const game = this.readGame(gameId);

    if (!game) {
      this.logger.warn(`Game not found: ${gameId}`);
      throw new HttpException('Game not found', HttpStatus.NOT_FOUND);
    }

    return game;
  }

  private updateGame(
    gameId: string,
    previously: string,
    currentStep: Step,
    nextSteps: Step[],
    price = 0,
  ): Game {
    const game = this.readGame(gameId);

    if (!game) {
      throw new HttpException('Game not found', HttpStatus.NOT_FOUND);
    }

    game.previously = previously;
    game.currentStep = currentStep;
    game.nextSteps = nextSteps;
    game.spent = roundEur((game.spent ?? 0) + price);
    this.writeGame(game);
    this.logger.log(`Updated game state for ID: ${gameId}`);
    return game;
  }

  async getModels(): Promise<ModelsResponse> {
    this.logger.log('Fetching available AI models from Infomaniak');

    try {
      const response = await fetch('https://api.infomaniak.com/1/ai/models', {
        headers: {
          Authorization: `Bearer ${process.env.INFOMANIAK_API_KEY}`,
        },
      });

      if (!response.ok) {
        const errorBody = await response.text();
        this.logger.error(
          `Failed to fetch models: ${response.status} - ${errorBody}`,
          'getModels',
        );
        throw new HttpException(
          {
            statusCode: response.status,
            message: 'Failed to fetch AI models',
            error: errorBody,
          },
          response.status,
        );
      }

      const data = (await response.json()) as ModelsResponse;
      this.logger.log(`Successfully fetched ${data.data?.length || 0} models`);
      return data;
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.error(
        `Unexpected error fetching models: ${error instanceof Error ? error.message : 'Unknown error'}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new HttpException(
        'Internal server error while fetching models',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  getState(gameId: string): Game {
    this.logger.log(`Fetching state for game ${gameId}`);
    return this.getGame(gameId);
  }

  getStories(): { slug: string; title: string; homepage_display: unknown }[] {
    this.logger.log('Fetching all stories');
    try {
      const storiesPath = join(process.cwd(), 'stories', 'stories.json');
      const storiesData = JSON.parse(
        readFileSync(storiesPath, 'utf-8'),
      ) as StoryData[];
      return storiesData
        .filter((story) => story.is_active === true)
        .map((story) => ({
          slug: story.slug,
          title: story.title,
          homepage_display: story.homepage_display,
        }));
    } catch (error) {
      this.logger.error(
        `Failed to load stories: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      throw new HttpException(
        'Failed to load stories',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  getStory(slug: string): StoryData {
    this.logger.log(`Fetching story with slug: ${slug}`);
    let stories: StoryData[];
    try {
      const storiesPath = join(process.cwd(), 'stories', 'stories.json');
      stories = JSON.parse(readFileSync(storiesPath, 'utf-8')) as StoryData[];
    } catch (error) {
      this.logger.error(
        `Failed to load stories: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      throw new HttpException(
        'Failed to load stories',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    const story = stories.find((s) => s.slug === slug);
    if (!story) {
      this.logger.warn(`Story not found: ${slug}`);
      throw new HttpException('Story not found', HttpStatus.NOT_FOUND);
    }

    return story;
  }

  async createStory(prompt: string, ownerAddress: string): Promise<StoryData> {
    this.logger.log(`Creating new story from prompt: ${prompt}`);
    const owner = ownerAddress.toLowerCase();
    // A first story is free until it is saved and claimed
    let free = this.creditsService.canClaimFreeStory(owner);
    if (free) {
      this.assertFreeDay();
    } else {
      this.assertCredits(owner);
    }

    // Read the instruction file
    let instructions: string;
    try {
      const instructionPath =
        process.env.AVVENTURA_INSTRUCTION_FILE_PATH ||
        join(process.cwd(), 'avventura-edit-instruction-file.md');
      instructions = readFileSync(instructionPath, 'utf-8');
      this.logger.log('Loaded story creation instructions');
    } catch (error) {
      this.logger.error(
        `Failed to load instruction file: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      throw new HttpException(
        'Instruction file not found',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [
      {
        role: 'user',
        content: prompt,
      },
    ];

    try {
      const apiKey = process.env.ANTHROPIC_API_KEY;

      if (!apiKey) {
        this.logger.error('ANTHROPIC_API_KEY is not configured');
        throw new HttpException(
          'ANTHROPIC_API_KEY is not configured',
          HttpStatus.INTERNAL_SERVER_ERROR,
        );
      }

      this.logger.debug(`Calling Claude API to create story`);

      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: MODEL,
          max_tokens: 8192,
          thinking: { type: 'between_tools' },
          system: instructions,
          messages,
        }),
      });

      if (!response.ok) {
        const errorBody = await response.text();
        this.logger.error(
          `Claude API error: ${response.status} ${response.statusText} - ${errorBody}`,
          'createStory',
        );
        throw new HttpException(
          {
            statusCode: response.status,
            message: 'Failed to get AI response',
            error: errorBody,
          },
          response.status >= 500 ? HttpStatus.BAD_GATEWAY : response.status,
        );
      }

      const data = (await response.json()) as {
        content: { type: string; text: string }[];
        usage?: TokenUsage;
      };

      // The call is paid whether or not its response makes a story
      const cost = data.usage
        ? this.pricingService.costEur(MODEL, data.usage)
        : 0;
      let slug: string | undefined;
      try {
        if (!data.content || data.content.length === 0) {
          this.logger.error('Invalid API response: no content returned');
          throw new HttpException(
            'Invalid response from AI service',
            HttpStatus.BAD_GATEWAY,
          );
        }

        const assistantMessage = data.content[0]?.text ?? '';

        if (!assistantMessage) {
          this.logger.warn('Empty assistant message in API response');
          throw new HttpException(
            'Empty response from AI service',
            HttpStatus.BAD_GATEWAY,
          );
        }

        this.logger.log(
          `Successfully received AI response (${assistantMessage.length} chars)`,
        );

        // Strip markdown code blocks if present
        let jsonString = assistantMessage.trim();
        if (jsonString.startsWith('```')) {
          jsonString = jsonString
            .replace(/^```(?:json)?\n/, '')
            .replace(/\n```$/, '');
        }

        // Parse the AI response
        let newStory: Omit<
          StoryData,
          'created_at' | 'updated_at' | 'is_active'
        >;
        try {
          newStory = JSON.parse(jsonString) as Omit<
            StoryData,
            'created_at' | 'updated_at' | 'is_active'
          >;
          slug = newStory.slug;
        } catch (parseError) {
          this.logger.error(
            `Failed to parse AI response: ${parseError instanceof Error ? parseError.message : 'Unknown error'}`,
          );
          this.logger.debug(`AI response was: ${assistantMessage}`);
          throw new HttpException(
            'Invalid JSON response from AI service',
            HttpStatus.BAD_GATEWAY,
          );
        }

        // Read existing stories
        const storiesPath = join(process.cwd(), 'stories', 'stories.json');
        let stories: StoryData[] = [];
        try {
          const storiesData = readFileSync(storiesPath, 'utf-8');
          stories = JSON.parse(storiesData) as StoryData[];
        } catch (error) {
          this.logger.error(
            `Failed to read stories file: ${error instanceof Error ? error.message : 'Unknown error'}`,
          );
          throw new HttpException(
            'Failed to read stories file',
            HttpStatus.INTERNAL_SERVER_ERROR,
          );
        }

        // Create complete story entry with metadata
        const completeStory: StoryData = {
          ...newStory,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          is_active: true,
          sessions: 0,
          requests: 0,
          ownerAddress,
        };

        // Add the new story to the array
        stories.push(completeStory);

        // Write back to the file
        try {
          writeFileSync(storiesPath, JSON.stringify(stories, null, 4), 'utf-8');
          this.logger.log(
            `Successfully added story with slug: ${completeStory.slug}`,
          );
        } catch (error) {
          this.logger.error(
            `Failed to write stories file: ${error instanceof Error ? error.message : 'Unknown error'}`,
          );
          throw new HttpException(
            'Failed to save story',
            HttpStatus.INTERNAL_SERVER_ERROR,
          );
        }

        if (free) {
          free = this.creditsService.claimFreeStory(owner, completeStory.slug);
        }
        return completeStory;
      } finally {
        this.writeCost(`story:${slug ?? 'unparsed'}`, cost);
        this.chargeOwner(owner, cost, slug, undefined, free);
      }
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.error(
        `Unexpected error in createStory: ${error instanceof Error ? error.message : 'Unknown error'}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new HttpException(
        'Internal server error while creating story',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  editStory(
    slug: string,
    updates: Partial<Omit<StoryData, 'created_at'>>,
    signerAddress: string,
  ): StoryData {
    this.logger.log(`Editing story with slug: ${slug}`);

    // Read existing stories
    const storiesPath = join(process.cwd(), 'stories', 'stories.json');
    let stories: StoryData[];
    try {
      const storiesData = readFileSync(storiesPath, 'utf-8');
      stories = JSON.parse(storiesData) as StoryData[];
    } catch (error) {
      this.logger.error(
        `Failed to read stories file: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      throw new HttpException(
        'Failed to read stories file',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    // Find the story to edit
    const storyIndex = stories.findIndex((s) => s.slug === slug);
    if (storyIndex === -1) {
      this.logger.warn(`Story not found: ${slug}`);
      throw new HttpException('Story not found', HttpStatus.NOT_FOUND);
    }

    const ownerAddress = stories[storyIndex].ownerAddress;
    if (
      !ownerAddress ||
      ownerAddress.toLowerCase() !== signerAddress.toLowerCase()
    ) {
      this.logger.warn(`Rejected edit of story ${slug} by ${signerAddress}`);
      throw new HttpException(
        'Only the story owner can edit it',
        HttpStatus.FORBIDDEN,
      );
    }

    const allowedUpdates = Object.fromEntries(
      Object.entries(updates ?? {}).filter(
        ([field]) => !PROTECTED_STORY_FIELDS.includes(field),
      ),
    ) as Partial<StoryData>;

    // Update the story with new values
    const updatedStory: StoryData = {
      ...stories[storyIndex],
      ...allowedUpdates,
      updated_at: new Date().toISOString(),
    };

    // Replace the story in the array
    stories[storyIndex] = updatedStory;

    // Write back to the file
    try {
      writeFileSync(storiesPath, JSON.stringify(stories, null, 4), 'utf-8');
      this.logger.log(`Successfully updated story with slug: ${slug}`);
    } catch (error) {
      this.logger.error(
        `Failed to write stories file: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      throw new HttpException(
        'Failed to save story',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }

    return updatedStory;
  }

  getMe(address: string): Me {
    const owner = address.toLowerCase();
    const stories = this.readAllStories().filter(
      (story) => this.ownerOf(story) === owner,
    );
    const spent = this.creditsService.spentByStory(
      stories.map((story) => story.slug),
    );
    const autoTopup = this.creditsService.autoTopup(owner);
    const freeStory = this.creditsService.freeStory(owner);
    return {
      address: owner,
      balance: roundEur(
        (this.creditsService.balance(owner) ?? 0) + this.freeAllowance(owner),
      ),
      stories: stories.map((story) => ({
        slug: story.slug,
        title: story.title,
        spent: spent[story.slug],
        free: story.slug === freeStory,
      })),
      freeStory:
        freeStory === null
          ? null
          : {
              slug: freeStory,
              spent: this.creditsService.freeStorySpent(freeStory),
              limit: this.freeStoryLimit,
            },
      autoTopup: autoTopup && autoTopupState(autoTopup),
    };
  }

  private readAllStories(): StoryData[] {
    try {
      const storiesPath = join(process.cwd(), 'stories', 'stories.json');
      return JSON.parse(readFileSync(storiesPath, 'utf-8')) as StoryData[];
    } catch (error) {
      this.logger.error(
        `Failed to load stories: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      throw new HttpException(
        'Failed to load stories',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  addCredits(
    address: string,
    amount: number,
    password: string,
  ): { added: number; credits: number } {
    const owner = address.toLowerCase();
    assertCreditsPassword(password, `credits top-up for ${owner}`);

    this.creditsService.open(owner, 0);
    const added = roundEur(amount);
    const credits = this.creditsService.topUp(owner, added);
    this.logger.log(`Added €${added} to ${owner}, credits now: €${credits}`);
    return { added, credits };
  }

  async move(
    gameId: string,
    choiceIndex: number,
  ): Promise<{
    previously: string;
    currentStep: Step;
    nextSteps: Step[];
    spent: number;
  }> {
    this.logger.log(
      `Processing move request for game ${gameId} with choice index: ${choiceIndex}`,
    );

    // Get the game
    const game = this.getGame(gameId);
    const language = game.language;
    const difficulty = game.difficulty ?? 'easy';
    const textLength = game.textLength ?? 'normal';
    const players = game.players || [];
    const playerNameReminder =
      players.length === 0
        ? ''
        : players.length === 1
          ? `\n- Default to "you" for ${players[0].name}'s actions/thoughts/senses in "previously" and "nextSteps"; mention their name only occasionally, not in every sentence`
          : `\n- CRITICAL: these players ARE the protagonist(s) — never write "you", use ${players
              .map((p) => p.name)
              .join(
                ' and ',
              )} by name in every sentence of "previously" and "nextSteps" that refers to them`;

    if (this.isEnding(game.currentStep)) {
      throw new HttpException('Game is over', HttpStatus.BAD_REQUEST);
    }

    // Validate choice index
    if (
      choiceIndex < 0 ||
      choiceIndex >= game.currentStep.options.length ||
      (game.nextSteps.length > 0 && choiceIndex >= game.nextSteps.length)
    ) {
      throw new HttpException('Invalid choice index', HttpStatus.BAD_REQUEST);
    }

    // Determine the new current step from nextSteps
    const newCurrentStep =
      game.nextSteps.length > 0
        ? game.nextSteps[choiceIndex]
        : game.currentStep;

    // An ending has nothing left to generate: skip the AI call
    if (this.isEnding(newCurrentStep)) {
      const ended = this.updateGame(
        gameId,
        game.previously,
        newCurrentStep,
        [],
      );
      this.logger.log(`Game ${gameId} ended with ${newCurrentStep.action}`);
      return {
        previously: game.previously,
        currentStep: newCurrentStep,
        nextSteps: [],
        spent: ended.spent ?? 0,
      };
    }

    // Load story content from stories.json
    let storyContent: string;
    let storyData: StoryData;
    try {
      const storiesPath = join(process.cwd(), 'stories', 'stories.json');
      const storiesData = JSON.parse(
        readFileSync(storiesPath, 'utf-8'),
      ) as StoryData[];
      const storyObj = storiesData.find((s) => s.slug === game.story);

      if (!storyObj) {
        throw new Error(`Story with slug "${game.story}" not found`);
      }

      storyContent = storyObj.content;
      storyData = storyObj;
      this.logger.log(`Story content loaded from ${game.story}`);
    } catch (error) {
      this.logger.error(
        `Failed to load story content: ${error instanceof Error ? error.message : 'Unknown error'}`,
      );
      throw new HttpException(
        'Story file not found',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
    const { owner, free } = this.payerOf(storyData);

    // Use prompt caching for static story instructions (cache_control)
    const cachedStoryInstructions = `# STORY INSTRUCTIONS
${storyContent}

**CRITICAL DESCRIPTION RULES:**
- The "desc" field must ONLY contain narrative description and storytelling
- Keep descriptions purely narrative and immersive
- The reader should understand what choice to make from the story context alone
- Present information and choices naturally within the narrative flow

**CRITICAL LANGUAGE INSTRUCTION:**
- Respond ENTIRELY in the language with ISO 639-1 code: ${language}
- ALL text in the JSON (descriptions, options, dialogue) must be in this language
- Maintain cultural authenticity while making it accessible to speakers of this language

**PATH DIVERGENCE REQUIREMENTS:**
- Each of the 3 paths MUST be EXTREMELY DIFFERENT from each other
- Different settings/locations: Each path should take place in different locations or environments
- Different characters: Each path should introduce unique NPCs that don't appear in other paths
- Different themes/tones: Each path should have a distinct emotional tone (adventure vs. danger vs. mystery vs. diplomacy, etc.)
- Mutually exclusive events: Choosing one path should lock out the events/opportunities from other paths
- Different consequences: Each path leads to fundamentally different outcomes, not just variations
- Different skills/resources: Each path should involve different abilities, tools, or knowledge
- Ensure paths remain distinct throughout the story, not converging back together`;

    const systemPrompt = `${cachedStoryInstructions}

## Difficulty: ${difficulty}
${DIFFICULTY_RULES[difficulty]}${TEXT_LENGTH_RULES[textLength]}

## Story Recap
${game.previously}

## Player's Choice
The player chose option ${choiceIndex + 1}: "${game.currentStep.options[choiceIndex]}"

## Your Task
Generate ONLY two fields:
1. A "previously" field: Update the story recap. If the recap is getting long (approaching 1500 characters), create a progressive summary that:
   - Keeps the most recent 2-3 events in detail
   - Summarizes earlier events more briefly
   - Maintains narrative continuity and key plot points
   - Maximum 1500 characters (this is HALF the previous limit to reduce prompt size)

   The new recap should combine: the previous recap + the chosen option ("${game.currentStep.options[choiceIndex]}") + the outcome ("${newCurrentStep.desc}")

2. A "nextSteps" field: An array of 3 possible future scenarios, one for each current option. Each scenario describes what will happen if that option is chosen.

**Response Format (ONLY JSON, no markdown):**
{
  "previously": "Updated recap with progressive summarization",
  "nextSteps": [
    {
      "desc": "What happens if option 1 is chosen",
      "options": ["Next Option 1", "Next Option 2", "Next Option 3"],
      "action": "continue"
    },
    {
      "desc": "What happens if option 2 is chosen",
      "options": ["Next Option 1", "Next Option 2", "Next Option 3"],
      "action": "continue"
    },
    {
      "desc": "What happens if option 3 is chosen",
      "options": ["Next Option 1", "Next Option 2", "Next Option 3"],
      "action": "continue"
    }
  ]
}

**IMPORTANT:**
- Return ONLY the JSON object with "previously" and "nextSteps" fields - DO NOT include "currentStep"
- No markdown code blocks
- Keep the story progressive and NEVER repeat situations or scenarios from the previously recap
- Each new scenario must introduce NEW elements, locations, characters, or events
- Each nextStep must meaningfully correspond to the option it represents
- Set action to "milestone" for significant story points, "continue" otherwise
${ENDING_RULE}${playerNameReminder}`;

    try {
      const { aiResponse, cost: totalCost } = await this.generateSteps<{
        previously: string;
        nextSteps: Step[];
      }>(
        cachedStoryInstructions,
        systemPrompt,
        `The player chose: ${game.currentStep.options[choiceIndex]}`,
        'move',
        difficulty,
        textLength,
      );

      // Use the exact Step from the previous nextSteps as the new currentStep
      // The AI only generates the new 'previously' recap and new 'nextSteps'

      const nextSteps = this.normalizeSteps(aiResponse.nextSteps);

      // Update the game with new state
      const updated = this.updateGame(
        gameId,
        aiResponse.previously,
        newCurrentStep,
        nextSteps,
        this.priceFor(totalCost),
      );
      this.writeCost(gameId, totalCost);
      this.chargeOwner(owner, totalCost, game.story, gameId, free);

      return {
        previously: aiResponse.previously,
        currentStep: newCurrentStep,
        nextSteps,
        spent: updated.spent ?? 0,
      };
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.error(
        `Unexpected error in move: ${error instanceof Error ? error.message : 'Unknown error'}`,
        error instanceof Error ? error.stack : undefined,
      );
      throw new HttpException(
        'Internal server error while processing AI request',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }
}
