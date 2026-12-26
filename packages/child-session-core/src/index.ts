/**
 * @gigamori/pi-child-session-core — shared core for pi in-process isolated child
 * sessions (dou2). Canonical designs:
 * dou2-extension-tool-propagation-design.md (decisions 1-15) and
 * dou2-shared-core-p0-remainder-design.md (M1-M3 / L1-L5 / D1-D3 / E1-E4).
 * This package is a library, not a pi extension (no factory export).
 */

export type {
	ChildExtensionsConfig,
	ExtensionCatalog,
	ExtensionCatalogEntry,
	ExtensionSelection,
	SelectExtensionsOptions,
} from "./catalog.js";
export { buildCatalog, selectExtensions } from "./catalog.js";
export type { InheritedExtensionEntriesOptions } from "./catalog-cli.js";
export {
	buildCliChildExtensionCatalog,
	buildCliExtensionCatalog,
	buildInheritedExtensionEntries,
	CLI_CHILD_DECLARED_ONLY_IDS,
	type CliChildExtensionCatalogOptions,
	readNearestPackageName,
} from "./catalog-cli.js";
export type {
	ChildRunContext,
	ChildRunDeliveryState,
	ChildRunDeliveryTarget,
	ChildRunExecution,
	ChildRunFinalResult,
	ChildRunHandle,
	ChildRunKind,
	ChildRunManager,
	ChildRunManagerOptions,
	ChildRunObservedSession,
	ChildRunSettled,
	ChildRunState,
	ChildRunStatus,
	ChildRunSteerResult,
	ChildRunStopResult,
	ChildRunSummary,
	ChildRunWaitResult,
	ShutdownHookLike,
	StartChildRunOptions,
	SwitchableChildRunManager,
} from "./child-runs.js";
export {
	createChildRunManager,
	createSwitchableChildRunManager,
	DEFAULT_CHILD_STEER_MESSAGE,
	DEFAULT_MAX_WAIT_SECONDS,
	formatChildRunResultText,
	STEER_REMAINING_SECONDS,
	stopChildRunsOnShutdown,
} from "./child-runs.js";
export type {
	AgentScope,
	ChildSessionConfig,
	ChildSessionConfigScope,
	ExplicitModelChannelParseResult,
} from "./child-session-config.js";
export {
	childSessionConfigPath,
	observeChildSessionSettings,
	parseExplicitModelChannel,
	resolveChildSessionConfig,
} from "./child-session-config.js";
export type { ClampableSession, ToolClampOptions, ToolClampResult } from "./clamp.js";
export { applyToolClamp, computeResolvedToolNames, isToolDeclaredChild } from "./clamp.js";
export type { ChildDeclaration } from "./declarations.js";
export { parseAgentDeclaration, parseForkSkillDeclaration, parseModelList } from "./declarations.js";
export {
	type DelegationBinding,
	type DelegationCheck,
	type DelegationChildVerification,
	DelegationContract,
	type DelegationEnvironment,
	type DelegationPolicy,
	type DelegationRequest,
	type DelegationResolution,
	type DelegationRoute,
	type DelegationSettingState,
	delegationEndpoint,
	delegationRevision,
	delegationSettings,
} from "./delegation.js";
export type {
	ChildResultPayload,
	CommandCtxLike,
	InputDeliveryResult,
	PiSendLike,
	SendMessageOptions,
} from "./delivery.js";
export { buildForkResultFallbackText, deliverCommandResult, deliverForkResult } from "./delivery.js";
export type {
	EffortLevel,
	ExecutionCandidate,
	ExecutionProfile,
	ExecutionProfiles,
	ExecutionProfilesParseResult,
	ParsedEffortLevel,
	ResolvedExecutionCandidate,
	ThinkingPolicy,
} from "./execution-profiles.js";
export {
	EFFORT_LEVELS,
	formatExecutionEffortError,
	parseEffortLevel,
	parseExecutionProfiles,
	resolveExecutionCandidate,
	THINKING_LEVELS,
} from "./execution-profiles.js";
export type { ChildHostPolicy, ChildSettingsContext } from "./host-policy.js";
export {
	childSessionConstructionOptions,
	createChildSettingsManager,
	getChildHostPolicy,
	setChildHostPolicy,
} from "./host-policy.js";
export type {
	ChildKind,
	ChildSessionHandle,
	CreateChildSessionOptions,
	LineageEntryData,
	ParentSessionRef,
	SessionLineage,
} from "./lineage.js";
export { createChildSessionManager, LINEAGE_CUSTOM_TYPE, LINEAGE_PARENT_PATH_KEY } from "./lineage.js";
export type {
	ChildSessionNode,
	ChildSessionScan,
	LineageDiscrepancy,
	LineageDiscrepancyKind,
} from "./lineage-scan.js";
export { findChildSessions, findLineageDiscrepancies, norm } from "./lineage-scan.js";
export type {
	CascadeResult,
	ExplicitModelChannel,
	ExplicitModelRef,
	ExplicitModelResolution,
	ExplicitPaletteInput,
	InheritedModel,
	ModelSpec,
} from "./models.js";
export {
	buildExplicitModelPalette,
	formatExplicitModelError,
	pickLatestByVersion,
	resolveDelegationModel,
	resolveExplicitModel,
	resolveInheritedModel,
	resolveModelCascade,
	resolveModelSpec,
	resolveModelSpecStrict,
} from "./models.js";
export { getFinalOutput } from "./output.js";
export {
	type FunctionLeaf,
	functionLeaves,
	type ProviderRegistrationComparison,
	type ProviderRegistrationSource,
} from "./provider-registration.js";
export type {
	BeforeChildRunStart,
	ChildRunOutcome,
	ChildRunScope,
	ChildRunScopeOptions,
	ChildRunSession,
	ChildRunTermination,
	ChildStopCause,
} from "./run-control.js";
export {
	createChildRunScope,
	DEFAULT_CHILD_TIMEOUT_SECONDS,
	DEFAULT_STOP_GRACE_SECONDS,
	formatChildRunOutcomeLine,
	isValidTimerSeconds,
	MAX_TIMER_SECONDS,
} from "./run-control.js";
export type { RunnableModelRuntime } from "./runnable.js";
export { explainUnrunnableModel, isModelRunnable } from "./runnable.js";
export type {
	CachedServices,
	ChildServicesOptions,
	InlineExtensionInput,
	TerminatableSession,
} from "./services.js";
export {
	buildChildServicesKey,
	getChildServices,
	getChildServicesEventBus,
	isChildServicesHeld,
	releaseChildServices,
	syncHostProviders,
	terminateChildSession,
} from "./services.js";
export {
	ChildServicesCache,
	childServicesCredentialWaits,
	DEFAULT_CHILD_SERVICES_DRAIN_TIMEOUT_MS,
	drainRetiredChildServices,
	retireChildServicesOnShutdown,
} from "./services-cache.js";
export type {
	DeclaredToolEntry,
	ResolvedDeclaredTools,
	ResolvedDenylist,
	ToolClampAllowlist,
} from "./tool-names.js";
export {
	buildToolClampAllowlist,
	canonicalToolName,
	formatUnhonoredDenyWarnings,
	formatWidenedToolWarnings,
	PI_BUILTIN_TOOL_NAMES,
	resolveDeclaredDenylist,
	resolveDeclaredTools,
	splitToolSpecifier,
	webToolName,
} from "./tool-names.js";
export type { ChildUsageRecord, RecordChildUsageOptions } from "./usage.js";
export { aggregateChildUsage, recordChildUsage } from "./usage.js";
export type {
	ChildWebTools,
	CreateChildSessionWithWebToolsOptions,
	CreateChildSessionWithWebToolsResult,
	PrepareChildWebToolsOptions,
	WebToolsAttachResult,
	WebToolsAttachTarget,
	WebToolsExtensionDeclaration,
	WebToolsExtensionDeclarationOptions,
	WebToolsMode,
	WebToolsPrepareReply,
	WebToolsPrepareRequest,
	WebToolsRole,
	WebToolsSession,
	WebToolsSettingInput,
} from "./web-tools.js";
export {
	applyWebToolsExtensionDeclaration,
	CLAUDE_AGENT_SDK_PACKAGE_ID,
	createChildSessionWithWebTools,
	DEFAULT_WEB_TOOLS_MODE,
	declaresWebTools,
	listExtensionToolNames,
	prepareChildWebTools,
	readChildWebToolsMode,
	readWebToolsFromConfigFile,
	readWebToolsSetting,
	WEB_FETCH_TOOL_NAME,
	WEB_SEARCH_TOOL_NAME,
	WEB_TOOL_NAMES,
	WEB_TOOLS_PREPARE_CHANNEL,
	WEB_TOOLS_PREPARE_TIMEOUT_MS,
	WEB_TOOLS_PROTOCOL_VERSION,
	WEB_TOOLS_SETTING_KEY,
} from "./web-tools.js";
