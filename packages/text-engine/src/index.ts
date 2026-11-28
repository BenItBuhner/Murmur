/**
 * Murmur text engine: raw speech transcript in, the text the speaker meant to type out.
 *
 * The model does the language work; the rules do only what a model cannot or must not: exact
 * commands with side effects, dictionary spellings, snippet expansion, and a verifier that makes
 * sure nothing the speaker said (above all, no number) was changed, lost or invented.
 *
 * Pure TypeScript with no dependencies, so the same code runs in the Electron main process and in
 * the Convex gateway; the Android app carries a port pinned to this one by a golden-file test.
 */
export * from './types'
export {
  countWords,
  capitalizeFirst,
  isQuestion,
  normalizeWhitespace,
  fixPunctuationSpacing,
  capitalizeSentences,
  applyTrailing,
  isMeaningful,
  editDistance,
  escapeRegex,
  wordRegex
} from './text'
export {
  extractPressEnter,
  applyLineCommands,
  applyLiteralPunctuation,
  applySpokenQuotes,
  applyScratchThat,
  type CommandResult
} from './commands'
export { removeFillers, DEFAULT_FILLERS } from './fillers'
export { applyDictionary, soundKey, buildSttPrompt, STT_BASE_PROMPT } from './dictionary'
export {
  findCorrections,
  editedSpan,
  parseLexicon,
  type CorrectionOptions,
  type WordCorrection,
  type EditedSpan
} from './corrections'
export {
  expandSnippets,
  fillPlaceholders,
  type Snippet,
  type SnippetContext,
  type SnippetResult
} from './snippets'
export { digitSignature, numberList, countUnits, isNumberWord, NUMBER_WORDS } from './numbers'
export {
  classifyApp,
  autoTone,
  isTechnical,
  findRule,
  resolveStyle,
  toneDescription,
  categoryHint,
  type AppContext,
  type StylePrefs,
  type StyleRule,
  type ResolvedStyle
} from './context'
export {
  SYSTEM_PROMPT,
  EXAMPLES,
  buildFormatMessages,
  buildCommandMessages,
  userMessage,
  dictionaryLine,
  languageLine,
  maxTokensFor,
  type FormatPromptOptions,
  type CommandPromptInput
} from './prompt'
export {
  AUTO_LANGUAGE,
  LANGUAGES,
  LANGUAGE_OPTIONS,
  languageName,
  languageLabel,
  sttLanguageField,
  type Language
} from './languages'
export {
  cleanModelOutput,
  droppedRun,
  endingCovered,
  endingKept,
  verifyOutput,
  type Verdict,
  type VerifyReason,
  type VerifyOptions
} from './verify'
export {
  prepareTranscript,
  basicCleanup,
  finish,
  continueFrom,
  type PreparedTranscript,
  type BasicCleanupOptions,
  type FinishOptions,
  type Finished
} from './cleanup'
export {
  alreadyClean,
  CLEAN_MAX_WORDS,
  HESITATION_WORDS,
  HESITATION_PHRASES,
  COMMAND_WORDS,
  COMMAND_PHRASES,
  CORRECTION_PHRASES,
  ENUMERATION_WORDS,
  ENUMERATION_PHRASES,
  FOREIGN_WORDS,
  type CleanDecision,
  type CleanOptions,
  type NotCleanReason
} from './clean'
export { formatTranscript, type FormatInput } from './format'
export {
  collapseLoops,
  suspectTail,
  dropLastWords,
  dropSilentSegments,
  isSilenceHallucination,
  isSilentStockPhrase,
  normalizePhrase,
  STOCK_PHRASE_MIN_PITCHED_MS,
  TAIL_PHRASE_MIN_SPEECH_MS,
  trailingStockPhrase,
  type TimedWord
} from './hallucination'
export { isPromptEcho, stripPromptEcho, promptLeakAt, cutPromptLeak } from './prompt-echo'
export {
  joinSeam,
  joinPieces,
  rawSeamContinues,
  lastSentenceStart,
  seamContext,
  stripEcho,
  type SeamJoin
} from './seam'
export {
  LAYOUT_MIN_WORDS,
  applyLayout,
  evenParagraphs,
  buildLayoutMessages,
  layoutPossible,
  layoutText,
  parseLayout,
  splitUnits,
  wantsLayout,
  type LayoutPlan,
  type LayoutResult
} from './layout'
export {
  PROFILES,
  PROFILE_IDS,
  addsParagraphs,
  applyCasing,
  grammarLine,
  isProfileId,
  keepParagraphs,
  layoutLine,
  profileOf,
  resolveLayout,
  type Profile,
  type ProfileId
} from './profiles'
