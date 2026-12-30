
export type ItemType = 'weapon' | 'armor' | 'potion' | 'misc';
export type EquipmentSlot = 'mainHand' | 'offHand' | 'armor' | 'head';

export interface StatModifier {
  flat?: number; // e.g., +5
  mult?: number; // e.g., 1.5 (which means +50%)
}

// The "template" of an item in the shop
export interface GameItem {
  id: string;
  name: string;
  description: string;
  type: ItemType;
  price: number;
  imageUrl?: string;
  stats?: {
    a?: number;
    b?: number;
    c?: number;
    d?: number;
    xBonus?: number;
    damage?: {
        mult?: number;
    };
    heal?: StatModifier;
    maxHp?: StatModifier;
    time?: StatModifier;
  };
  slot?: EquipmentSlot;
  maxDurability?: number;
  inShop?: boolean;
  goldValue?: number; // Consuming/opening grants this amount of gold
  order?: number; // Sorting order within its subgroup (default: 1)
}

export interface InventoryItem {
  itemId: string;
  obtainedAt: number;
  instanceId: string;
  durability?: number;
  maxDurability?: number;
  customData?: {
    goldAmount?: number;
    reason?: string;
    title?: string;
    isKeyItem?: boolean;
  };
}

export interface CharacterStats {
  a: number; // Coefficient for x^3 (Unlocks Lvl 50)
  b: number; // Coefficient for x^2 (Unlocks Lvl 20)
  c: number; // Coefficient for x   (Linear)
  d: number; // Constant term
}

export interface CharacterSkills {
  algebra: number;
  functions: number;
  geometry: number;
  probabilityAndStatistics: number;
  calculus: number;
}

export interface PkmAchievementEntry {
  activityId: string;
  activityName: string;
  code: string;
  earnedAt: number;
}

export interface PendingManualStoryReward {
  storyId: string;
  flag: string;
  xp?: number;
  gold?: number;
  storyFlag?: string;
}

export interface Character {
  ownerUid: string;
  name: string;
  level: number;
  xp: number;
  gold: number;
  maxHp: number;
  hp: number;
  stats: CharacterStats;
  skills: CharacterSkills;
  unspentPoints: number;
  inventory: InventoryItem[];
  equipment: {
    mainHand: string | null;
    offHand: string | null;
    armor: string | null;
    head: string | null;
  };
  createdAt?: any;
  updatedAt?: any;
  completedStoryEvents: string[]; // List of IDs like ["intro_01", "chapter_1_done"]
  storyFlags: string[]; // e.g., ["DEFEATED_GOBLIN_KING"]
  pendingProgressionFlags?: string[];
  manualProgressionFlags?: string[]; // Progression flags entered manually on the map (cleared on New Game)
  unlockedContinents: string[];   // List of IDs like ["cont_1", "cont_2"]
  encounterWins: { [encounterId: string]: number };
  claimedKeyItems?: string[]; // Run-scoped key item IDs already delivered (independent of inventory)
  rewardedStoryIds?: string[]; // Run-scoped story IDs whose executable rewards have been granted
  pendingManualStoryRewards?: Record<string, PendingManualStoryReward>; // Lightweight links from manually completed stories awaiting a legitimate victory
  imageUrl?: string;
  pkmStudentId?: string; // Pokemáticos Public Identifier
  pkmAchievements?: Record<string, PkmAchievementEntry>; // Saved achievement codes keyed by activityId
  runId?: string; // Server-managed character generation ID for safe New Game isolation
  activeBattleLock?: ActiveBattleLock | null; // Optional temporary ownership lock during active battle
  lastResolvedBattle?: LastResolvedBattleMarker | null; // Bounded idempotency marker for last committed battle
}

export interface ActiveBattleLock {
  battleId: string;
  runId: string | null;
  encounterId: string;
  acquiredAt: any;
  renewedAt: any;
}

export interface LastResolvedBattleMarker {
  battleId: string;
  runId: string | null;
  outcome: 'win' | 'loss' | 'escape';
  resolvedAt: any;
}

export interface Monster {
  id?: string;
  name: string;
  description?: string;
  emoji?: string;
  attackDamage?: number;
  level?: number;
  maxHp: number;
  hp: number;
}

export interface Question {
  id:string;
  text: string;
  answer: number;
  packId?: string;
  order?: number;
  timeLimit?: number;
}

// A block of content (text, latex, or image)
export interface ContentBlock {
    type: 'text' | 'latex' | 'image';
    value: string;
}

// A single choice in a structured question, containing multiple content blocks
export interface StructuredChoice {
    content: ContentBlock[];
}

export type QuestionDoc = {
  id?: string;
  title?: string;
  
  // New structured content fields
  promptContent?: ContentBlock[]; 
  choicesContent?: StructuredChoice[];

  // --- LEGACY FIELDS (for backward compatibility) ---
  promptType?: "text" | "latex" | "image";
  promptText?: string; 
  promptLatex?: string;
  promptImageUrl?: string;
  choices?: string[]; 

  choiceType?: "text" | "latex";
  correctIndex: number;
  rewardXp?: number;
  rewardGold?: number;
  tags: string[];
  packId?: string;
  order?: number;
  groupId?: string; // Links questions that belong to the same multi-part exercise
  timeLimit: number;
  imageUrl?: string;
  solutionUrl?: string; // Optional URL to video walkthrough, image solution, or interactive applet
  solutionText?: string; // Optional text / LaTeX explanation of the solution
  aiSolution?: {
    text: string;
    verifiedCorrectIndex?: number;
    isDiscrepancy?: boolean;
    discrepancyNote?: string;
    generatedAt?: number;
    model?: string;
    locationOrder?: number | null;
  };
};

export type FoeDoc = {
  id?: string;
  name: string;
  description?: string;
  emoji?: string;
  maxHp: number;
  attackDamage: number;
  imageUrl?: string;
};

export type GameLocation = {
  id: string;
  name: string;
  description: string;
  order: number; // To sort them (1. Forest, 2. Caves...)
  imageUrl?: string;
  pathColor?: string; // Hex color for the connecting path in aerial map view (e.g. #fbbf24)
  unlockRequirements?: {
    storyFlags?: string[];
    flagLogic?: FlagLogic;
    flagExpression?: string;
    skills?: Partial<CharacterSkills>;
  };
  assignedTags?: string[]; // Curriculum unit tags uniquely mapped to this location
};

export type SubAreaNodeType = 'encounter' | 'boss' | 'puzzle' | 'lore' | 'shop';

export interface FlagLogicGroup {
  id?: string;
  op?: 'AND' | 'OR';
  operator?: 'AND' | 'OR';
  flags: string[];
}

export interface FlagLogic {
  rootOp?: 'AND' | 'OR';
  rootOperator?: 'AND' | 'OR';
  groups: FlagLogicGroup[];
  expressionText?: string;
}


export type SubArea = {
  id: string;
  locationId: string; // Foreign key to the 'locations' collection
  name: string;
  description: string;
  order: number; // To order sub-areas within a location (1, 2, 3...)
  imageUrl?: string;
  x?: number; // 0 to 100 (percentage horizontal position on aerial background)
  y?: number; // 0 to 100 (percentage vertical position on aerial background)
  nodeType?: SubAreaNodeType; // defaults to 'encounter'
  waypoints?: { x: number; y: number }[]; // Path bend points (0-100%) on the segment leading from the previous sub-area to this one
  previousSubAreaIds?: string[]; // IDs of previous sub-areas this node connects from (takes precedence over 'order')
  customEmoji?: string; // Custom emoji or character for the map pin
  pinColor?: string; // Custom color for the sub-area pin (hex code)
  customDescription?: string; // Custom description displayed right under the pin on the location map
  unlockRequirements?: {
    storyFlags?: string[]; // e.g., ["DEFEATED_GOBLIN_KING"]
    flagLogic?: FlagLogic; // (a OR b) AND c structured grouping
    flagExpression?: string; // string expression for boolean flags
    skills?: Partial<CharacterSkills>; // e.g., { algebra: 10 }
  };
};

export interface EncounterWave {
  foeId: string;
  questionTags?: string[]; // Optional per-wave tag override; inherits encounter questionTags if empty
}

export type EncounterItemRewardType = 'key' | 'drop';

export interface EncounterItemReward {
  itemId: string;
  rewardType: EncounterItemRewardType;
  /** Probability from 0 to 100 (decimals allowed). Ignored for key items (always 100% once per run). */
  probability?: number;
  /** Always true for key items; false/omitted for repeatable random drops. */
  oncePerGame?: boolean;
}

export type EncounterDoc = {
  id?: string;
  title: string;
  description?: string;
  order?: number;
  subAreaId: string; // Foreign key to the 'subAreas' collection
  locationId: string; // Legacy foreign key
  foeId: string;
  foes?: string[];
  waves?: EncounterWave[];
  questionTag: string; //legacy
  questionTags?: string[];
  damagePerCorrect?: number;
  winRewardXp?: number;
  winRewardGold?: number;
  winRewardSkills?: Partial<CharacterSkills>;
  timeMultiplier?: number;
  winRewardItems?: string[];
  /** New F3 item reward configuration. When present (even as []), overrides legacy winRewardItems. */
  itemRewards?: EncounterItemReward[];
  winRewardStoryFlag?: string; // Story flag to grant on victory
  shuffleQuestions?: boolean;
  imageUrl?: string;
  emoji?: string;
  specialFightId?: string; // Optional ID of registered special fight (e.g. 'loc2_vieta_scales')
  phase2TimeSpeedPercent?: number; // % faster timer in Phase 2 after clearing special fight (default 25)
  // Store encounter fields
  encounterType?: 'battle' | 'shop'; // 'battle' (default) or 'shop'
  shopItemIds?: string[]; // Specific item IDs sold in this store encounter
  shopGreeting?: string; // Merchant dialogue
  // Pokemáticos Reward Code field
  pkmActivityId?: string; // Stable activity identifier (e.g. 'library_guardian', 'algebra_trial_01')
};

export type UnlockedSubArea = {
  unlockedAt: any; // Using 'any' for Firebase ServerTimestamp
  runId?: string | null;
}

// =========================================
// 🔑 GM ACCESS CODES & EXCEPTIONAL GRANTS
// =========================================

export type AccessCodeDestinationType = 'location' | 'subArea';

export interface AccessCodeDoc {
  id: string;
  code: string;
  normalizedCode: string;
  destinationType: AccessCodeDestinationType;
  locationId: string;
  subAreaId: string | null;
  active: boolean;
  redemptionCount: number;
  createdAt?: any;
  updatedAt?: any;
  createdByUid?: string;
  // Computed server-side for the GM panel only
  destinationName?: string;
  locationName?: string;
  missingDestination?: boolean;
}

export interface AccessGrant {
  codeId: string;
  destinationType: AccessCodeDestinationType;
  locationId: string;
  subAreaId: string | null;
  grantedAt?: any;
  runId?: string | null;
}

export type RedeemAccessCodeStatus =
  | 'redeemed'
  | 'already-redeemed'
  | 'invalid'
  | 'destination-unavailable'
  | 'missing-character'
  | 'stale-run';

export interface RedeemAccessCodeResponse {
  status: RedeemAccessCodeStatus;
  grant?: AccessGrant;
  destinationType?: AccessCodeDestinationType;
  destinationName?: string;
  locationName?: string;
}

// =========================================
// 📖 STORY ENGINE TYPES
// =========================================

export type StoryTrigger =
  | "ON_LOGIN"           // Plays immediately when opening the game
  | "ON_FIRST_MAP_ENTER" // Plays when the player clicks the map for the first time
  | "ON_ENTER_MAP"       // Plays when entering a specific map/continent
  | "ON_VICTORY"         // Plays after winning a specific encounter
  | "ON_DEFEAT"          // Plays after losing a specific encounter
  | "ON_LEVEL_UP"       // Plays when reaching a specific level
  | "ON_OBJECT_CONDITIONS"; // Plays when certain object conditions are met, for example, retrieving all pieces of a core or finding a key

export interface StoryEvent {
  id: string;            // Unique ID (e.g., "intro_01")
  title: string;         // Internal name
  triggerType: StoryTrigger;
  triggerCondition: string; // The ID of the thing that triggers it (e.g., "encounter_rat_king")

  // The actual visual novel sequence
  scenes: StoryScene[];

  // What happens when the story finishes?
  rewards?: {
    xp?: number;
    gold?: number;
    unlockMapId?: string; // Unlocks a new continent
    unlockEncounterId?: string; // Unlocks a new fight
    storyFlag?: string; // a flag to add to the character's storyFlags array
  };

  // Is it repeatable? Usually stories play once.
  oneTime: boolean;
}

export type SceneCommand = "PROMPT_NAME";

export interface StoryScene {
  id: string;
  speakerName?: string;    // e.g., "Wise Wizard"
  speakerSprite?: string;  // URL to image
  text: string;            // "Welcome to the world of Math!"
  backgroundUrl?: string;  // URL to background
  musicUrl?: string;       // URL to background music
  videoUrl?: string;       // URL to a video that will play instead of background/sprite
  loopVideo?: boolean;   // Should the video loop?
  fadeIn?: boolean;
  fadeOut?: boolean;
  command?: SceneCommand;

  // Interaction (Simple Version)
  choices?: {
    text: string;          // "I am ready!"
    nextSceneId: string;   // Jumps to specific scene
  }[];

  // If no choices, where does the "Next" button go?
  nextSceneId?: string | "END";
}

export type ReportStatus = 'pending' | 'resolved' | 'rewarded' | 'dismissed';
export type ReportCategory = 'question' | 'bug' | 'suggestion' | 'other';

export interface GameReport {
  id: string;
  category: ReportCategory;
  status: ReportStatus;
  userId: string;
  userEmail?: string;
  characterName?: string;
  questionId?: string;
  questionTitle?: string;
  questionPrompt?: string;
  subAreaId?: string;
  locationId?: string;
  problemDescription: string;
  issueType: string;
  selectedChoiceIndex?: number;
  expectedCorrectIndex?: number;
  configuredCorrectIndex?: number;
  aiSolutionText?: string;
  rewardGold?: number;
  rewardItemInstanceId?: string;
  gmNotes?: string;
  createdAt?: any;
  updatedAt?: any;
}

// =========================================
// 💡 EXPLANATION REQUESTS & PRIVATE DRAFTS (F4)
// =========================================

export interface ExplanationRequestDoc {
  questionId: string;
  ownerUid: string;
  requestedAt: any;
}

export type ExplanationDraftOrigin = 'ai' | 'manual';

export interface ExplanationDraftDoc {
  questionId: string;
  text: string;
  verifiedCorrectIndex: number | null;
  isDiscrepancy: boolean;
  discrepancyNote: string;
  generatedAt: number | null;
  updatedAt: any;
  model: string | null;
  locationOrder: number | null;
  origin: ExplanationDraftOrigin;
  reviewed: boolean;
  questionSnapshotHash: string;
}
