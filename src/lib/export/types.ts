import type {
  CharacterSkills,
  EquipmentSlot,
  FlagLogic,
  ItemType,
  StoryTrigger,
  SubAreaNodeType,
} from '@/types/game';

export const EXPORT_VERSION = '1.0.0';

export type ExportCategory =
  | 'items'
  | 'questions'
  | 'locations'
  | 'subAreas'
  | 'encounters'
  | 'foes'
  | 'stories'
  | 'tags';

export type ExportFormat = 'txt' | 'json' | 'csv';

export type TagMatchMode = 'any' | 'all';

export type GroupMatchMode = 'exact' | 'partial';

export type ShopAvailabilityFilter = 'all' | 'inShop' | 'notInShop';

export type SolutionStatusFilter = 'all' | 'none' | 'gm' | 'ai' | 'discrepancy';

export type QuestionPreset = 'fullAudit' | 'studentWorksheet' | 'custom';

export interface ItemFilters {
  type: ItemType | 'all';
  slot: EquipmentSlot | 'all';
  shopStatus: ShopAvailabilityFilter;
  search: string;
}

export interface QuestionFilters {
  tags: string[];
  tagMatchMode: TagMatchMode;
  locationIds: string[];
  withoutTags: boolean;
  withoutLocations: boolean;
  solutionStatus: SolutionStatusFilter;
  hasGmSolution: boolean;
  hasAiSolution: boolean;
  hasNoSolution: boolean;
  hasAiDiscrepancy: boolean;
  minTimeLimit: string;
  maxTimeLimit: string;
  groupId: string;
  groupMatchMode: GroupMatchMode;
  search: string;
}

export interface GenericSearchFilter {
  search: string;
}

export interface QuestionExportOptions {
  includeCorrectAnswers: boolean;
  includeGmSolutions: boolean;
  includeAiSolutions: boolean;
  includeAiVerification: boolean;
  includeTechnicalMetadata: boolean;
  includeCompleteGroups: boolean;
  includeImageReferences: boolean;
}

export const FULL_AUDIT_QUESTION_OPTIONS: QuestionExportOptions = {
  includeCorrectAnswers: true,
  includeGmSolutions: true,
  includeAiSolutions: true,
  includeAiVerification: true,
  includeTechnicalMetadata: true,
  includeCompleteGroups: true,
  includeImageReferences: true,
};

export const STUDENT_WORKSHEET_QUESTION_OPTIONS: QuestionExportOptions = {
  includeCorrectAnswers: false,
  includeGmSolutions: false,
  includeAiSolutions: false,
  includeAiVerification: false,
  includeTechnicalMetadata: false,
  includeCompleteGroups: true,
  includeImageReferences: true,
};

export const DEFAULT_ITEM_FILTERS: ItemFilters = {
  type: 'all',
  slot: 'all',
  shopStatus: 'all',
  search: '',
};

export const DEFAULT_QUESTION_FILTERS: QuestionFilters = {
  tags: [],
  tagMatchMode: 'any',
  locationIds: [],
  withoutTags: false,
  withoutLocations: false,
  solutionStatus: 'all',
  hasGmSolution: false,
  hasAiSolution: false,
  hasNoSolution: false,
  hasAiDiscrepancy: false,
  minTimeLimit: '',
  maxTimeLimit: '',
  groupId: '',
  groupMatchMode: 'exact',
  search: '',
};

export interface ExportCategoryMeta {
  id: ExportCategory;
  label: string;
  description: string;
  sourceCollections: string[];
}

export const EXPORT_CATEGORIES: ExportCategoryMeta[] = [
  {
    id: 'items',
    label: 'Items',
    description: 'Shop and non-shop items with exact unmodified numeric stats.',
    sourceCollections: ['items'],
  },
  {
    id: 'questions',
    label: 'Questions',
    description: 'Modern, legacy, and mixed questions with answers, solutions, and groups.',
    sourceCollections: ['questions', 'locations'],
  },
  {
    id: 'locations',
    label: 'Locations',
    description: 'Real game locations (excludes auxiliary config/icon docs) with sub-area links.',
    sourceCollections: ['locations', 'subAreas'],
  },
  {
    id: 'subAreas',
    label: 'Sub-Areas',
    description: 'Map pins, coordinates, unlock rules, and encounter links.',
    sourceCollections: ['subAreas', 'locations', 'encounters'],
  },
  {
    id: 'encounters',
    label: 'Encounters',
    description: 'Battle and shop encounters with waves, rewards, tags, and foe links.',
    sourceCollections: ['encounters', 'locations', 'subAreas', 'foes'],
  },
  {
    id: 'foes',
    label: 'Foes',
    description: 'Enemy definitions with HP, attack damage, emoji, and sanitized image ref.',
    sourceCollections: ['foes'],
  },
  {
    id: 'stories',
    label: 'Stories',
    description: 'Visual novel events, triggers, scenes, dialogues, choices, and rewards.',
    sourceCollections: ['stories'],
  },
  {
    id: 'tags',
    label: 'Tags',
    description: 'Derived inventory of question and location tags, solution coverage, and conflicts.',
    sourceCollections: ['questions', 'locations'],
  },
];

export interface RawDocumentEntry {
  id: string;
  data: Record<string, unknown>;
}

export interface LoadedRawDatasets {
  items?: RawDocumentEntry[];
  questions?: RawDocumentEntry[];
  locations?: RawDocumentEntry[];
  subAreas?: RawDocumentEntry[];
  encounters?: RawDocumentEntry[];
  foes?: RawDocumentEntry[];
  stories?: RawDocumentEntry[];
}

export interface ExportStatsExact {
  a?: number | null;
  b?: number | null;
  c?: number | null;
  d?: number | null;
  xBonus?: number | null;
  damage?: {
    mult?: number | null;
  };
  maxHp?: {
    flat?: number | null;
    mult?: number | null;
  };
  heal?: {
    flat?: number | null;
    mult?: number | null;
  };
  time?: {
    flat?: number | null;
    mult?: number | null;
  };
}

export interface ExportItemRecord {
  documentId: string;
  itemId?: string | null;
  name?: string | null;
  description?: string | null;
  type?: ItemType | string | null;
  slot?: EquipmentSlot | string | null;
  price?: number | null;
  order?: number | null;
  inShop?: boolean | null;
  maxDurability?: number | null;
  goldValue?: number | null;
  imageRef?: string | null;
  stats?: ExportStatsExact;
}

export interface ExportContentBlock {
  type: 'text' | 'latex' | 'image';
  value: string;
  position: number;
}

export interface ExportChoiceRecord {
  index: number;
  letter: string;
  text: string;
  blocks?: ExportContentBlock[];
  imageRefs?: string[];
}

export interface ExportQuestionRecord {
  exerciseNumber?: number;
  groupNumber?: number;
  partNumber?: number;
  documentId?: string;
  title?: string | null;
  structureType?: 'modern' | 'legacy' | 'mixed' | 'empty';
  promptDisplay: string;
  promptContent?: ExportContentBlock[];
  promptText?: string | null;
  promptLatex?: string | null;
  promptType?: string | null;
  promptImageRef?: string | null;
  legacyImageRef?: string | null;
  hasImageDependency?: boolean;
  imageRefs?: string[];
  choices: ExportChoiceRecord[];
  legacyChoices?: ExportChoiceRecord[];
  choiceType?: string | null;
  hasStructuralDiscrepancy?: boolean;
  structuralDiscrepancies?: string[];
  tags?: string[];
  associatedLocationIds?: string[];
  associatedLocationNames?: string[];
  hasLocationConflict?: boolean;
  groupId?: string | null;
  order?: number | null;
  groupMatchedCount?: number;
  groupTotalCount?: number;
  groupIncomplete?: boolean;
  addedToCompleteGroup?: boolean;
  packId?: string | null;
  timeLimit?: number | null;
  rewardXp?: number | null;
  rewardGold?: number | null;
  // Answer & solution fields (strictly omitted in Student Worksheet mode!)
  correctIndex?: number | null;
  correctLetter?: string | null;
  correctAnswerContent?: string | null;
  solutionText?: string | null;
  solutionUrl?: string | null;
  aiSolutionText?: string | null;
  aiIsDiscrepancy?: boolean | null;
  aiDiscrepancyNote?: string | null;
  aiVerifiedCorrectIndex?: number | null;
  aiVerifiedCorrectLetter?: string | null;
  aiModel?: string | null;
  aiGeneratedAt?: string | number | null;
  aiLocationOrder?: number | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface ExportUnlockRequirements {
  storyFlags?: string[];
  flagLogic?: FlagLogic;
  flagExpression?: string;
  skills?: Partial<CharacterSkills>;
}

export interface ExportLocationRecord {
  documentId: string;
  name: string;
  description?: string | null;
  order: number;
  assignedTags: string[];
  pathColor?: string | null;
  imageRef?: string | null;
  unlockRequirements?: ExportUnlockRequirements;
  subAreaCount: number;
  subAreaIds: string[];
  subAreaNames: string[];
}

export interface ExportSubAreaRecord {
  documentId: string;
  name: string;
  description?: string | null;
  customDescription?: string | null;
  order?: number | null;
  locationId?: string | null;
  locationName?: string | null;
  nodeType?: SubAreaNodeType | string | null;
  x?: number | null;
  y?: number | null;
  waypoints?: Array<{ x: number; y: number }>;
  previousSubAreaIds?: string[];
  customEmoji?: string | null;
  pinColor?: string | null;
  imageRef?: string | null;
  unlockRequirements?: ExportUnlockRequirements;
  encounterCount: number;
  encounterIds: string[];
  encounterTitles: string[];
}

export interface ExportEncounterWave {
  waveNumber: number;
  foeId: string;
  foeName?: string | null;
  questionTags?: string[];
}

export interface ExportEncounterItemReward {
  itemId: string;
  rewardType: 'key' | 'drop';
  probability?: number | null;
  oncePerGame: boolean;
}

export interface ExportEncounterRecord {
  documentId: string;
  title: string;
  rawTitle?: string | null;
  description?: string | null;
  rawDescription?: string | null;
  order?: number | null;
  encounterType: 'battle' | 'shop' | string;
  locationId?: string | null;
  locationName?: string | null;
  subAreaId?: string | null;
  subAreaName?: string | null;
  foeId?: string | null;
  foes?: string[];
  waves?: ExportEncounterWave[];
  questionTags: string[];
  legacyQuestionTag?: string | null;
  shuffleQuestions?: boolean | null;
  timeMultiplier?: number | null;
  damagePerCorrect?: number | null;
  winRewardXp?: number | null;
  winRewardGold?: number | null;
  winRewardSkills?: Partial<CharacterSkills>;
  winRewardItems?: string[];
  itemRewards?: ExportEncounterItemReward[];
  winRewardStoryFlag?: string | null;
  pkmActivityId?: string | null;
  specialFightId?: string | null;
  phase2TimeSpeedPercent?: number | null;
  shopItemIds?: string[];
  shopGreeting?: string | null;
  imageRef?: string | null;
  emoji?: string | null;
}

export interface ExportFoeRecord {
  documentId: string;
  name: string;
  description?: string | null;
  emoji?: string | null;
  maxHp?: number | null;
  attackDamage?: number | null;
  imageRef?: string | null;
}

export interface ExportStoryScene {
  id: string;
  speakerName?: string | null;
  speakerSpriteRef?: string | null;
  text: string;
  backgroundRef?: string | null;
  musicRef?: string | null;
  videoRef?: string | null;
  loopVideo?: boolean | null;
  fadeIn?: boolean | null;
  fadeOut?: boolean | null;
  command?: string | null;
  choices?: Array<{
    text: string;
    nextSceneId: string;
  }>;
  nextSceneId?: string | null;
}

export interface ExportStoryRecord {
  documentId: string;
  storyId?: string | null;
  title: string;
  triggerType: StoryTrigger | string;
  triggerCondition?: string | null;
  oneTime?: boolean | null;
  sceneCount: number;
  scenes: ExportStoryScene[];
  rewards?: {
    xp?: number | null;
    gold?: number | null;
    unlockMapId?: string | null;
    unlockEncounterId?: string | null;
    storyFlag?: string | null;
  };
}

export interface ExportTagRecord {
  tag: string;
  normalizedTag: string;
  questionCount: number;
  associatedLocationIds: string[];
  associatedLocationNames: string[];
  hasLocationConflict: boolean;
  assignedToLocationWithZeroQuestions: boolean;
  gmSolutionCount: number;
  aiSolutionCount: number;
  noSolutionCount: number;
  aiDiscrepancyCount: number;
}

export interface IncompleteGroupWarning {
  groupId: string;
  matchedCount: number;
  totalCount: number;
  missingIds: string[];
}

export interface ExportWarnings {
  skippedAuxiliaryLocations: number;
  skippedAuxiliaryLocationIds: string[];
  incompleteGroups: IncompleteGroupWarning[];
  conflictQuestionCount: number;
  unlocatedQuestionCount: number;
  structuralDiscrepancyCount?: number;
}

export type AnyExportRecord =
  | ExportItemRecord
  | ExportQuestionRecord
  | ExportLocationRecord
  | ExportSubAreaRecord
  | ExportEncounterRecord
  | ExportFoeRecord
  | ExportStoryRecord
  | ExportTagRecord;

export interface ExportBundle<T extends AnyExportRecord = AnyExportRecord> {
  exportVersion: string;
  exportedAt: string;
  category: ExportCategory;
  categoryLabel: string;
  notice: string;
  preset?: QuestionPreset;
  filters?: Record<string, unknown>;
  options?: Record<string, unknown>;
  recordCount: number;
  warnings?: ExportWarnings;
  records: T[];
}
