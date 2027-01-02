export const UNSUPPORTED = Object.freeze({ unsupported: true });

export const RUNTIME_CONTRACT = Object.freeze({
  identity: Object.freeze({ required: true, members: Object.freeze({ findExecutable: 'required', launcherWrapsNative: 'required' }) }),
  install: Object.freeze({ required: true, members: Object.freeze({
    probeVersion: 'required',
    probeVersionSync: 'optional', // Bounded version read for synchronous admission.
    install: 'optional',
    installNotice: 'optional',
    upgradeCli: 'optional',
    latestVersion: 'optional', // Static GitHub, npm or platform JSON manifest source.
    installsToLocalBin: 'optional',
    dailyUpgradePrompt: 'optional',
    uninstall: 'optional',
    postUpgradeSync: 'optional',
    retiredProjectFiles: 'optional',
  }) }),
  auth: Object.freeze({ required: true, members: Object.freeze({
    checkAuth: 'required',
    remedy: 'required',
    credentialFiles: 'required',
    protectedPaths: 'required',
    credentialKinds: 'optional',
    saveBaseUrl: 'optional',
    baseUrlExample: 'optional',
    nativeLogin: 'optional',
    afterLogin: 'optional',
    overrideWarnings: 'optional',
    initOptionsFromEnv: 'optional',
    initAuthenticate: 'optional',
    initApplyBaseUrl: 'optional',
    initPersist: 'optional',
    cliHelp: 'required',
  }) }),
  credentials: Object.freeze({ required: false, members: Object.freeze({
    kinds: 'required',
    envKeys: 'required',
    store: 'optional',
    verify: 'required',
    launch: 'required',
    overrideWarnings: 'required',
    login: 'optional',
    accountIdentity: 'optional',
    builtinKind: 'required',
    builtinBaseUrl: 'required',
    readSecret: 'optional', // Needed when store() owns the secret format.
    defaultBaseUrl: 'optional', // Fallback for a kind requiring an address.
    savedNotice: 'optional',
  }) }),
  launch: Object.freeze({ required: true, members: Object.freeze({
    prepare: 'required',
    buildArgs: 'required',
    env: 'required',
    helpProbe: 'required',
    promptPlacement: 'required',
    efforts: 'optional',
    overrideHelpFlags: 'optional',
    checkAutonomous: 'optional',
    preAccept: 'optional',
    modelConfig: 'optional', // A config.json-backed adapter can declare its zylosConfigKey.
    // The adapter passes the resolved default model to the runtime in argv.
    passesDefaultModel: 'optional',
    validateOverride: 'optional',
  }) }),
  infer: Object.freeze({ required: false, members: Object.freeze({
    // Prepare must settle after any subprocess it starts has exited, including on abort.
    prepare: 'required',
    vision: 'required',
    localSignIn: 'required',
  }) }),
  dream: Object.freeze({ required: true, members: Object.freeze({
    // Preparation may be asynchronous and receives the invocation's abort signal.
    prepare: 'required',
    decodeOutput: 'optional',
    describeFailure: 'optional',
    decodeUsage: 'optional',
    // Inspect invocation-local evidence. allMemoryToolsDenied requires a confirmed
    // memory-tool denial and evidence that no memory tool was allowed or reached its server.
    inspectToolAccess: 'optional',
    defaultModel: 'required',
    defaultEffort: 'optional',
    fallbackEfforts: 'optional',
    normalizeModel: 'optional',
  }) }),
  naming: Object.freeze({ required: true, members: Object.freeze({
    defaultModel: 'required',
    defaultEffort: 'optional',
  }) }),
  instructions: Object.freeze({ required: true, members: Object.freeze({
    template: 'required',
    output: 'required',
    sessionStartInjection: 'optional',
  }) }),
  input: Object.freeze({ required: true, members: Object.freeze({
    bracketedPaste: 'required',
    inputState: 'required',
    requireEmptyBeforePaste: 'required',
    pasteCharThreshold: 'required',
    dismissOverlay: 'optional',
    dismissBeforePaste: 'optional', // Recognize a blocking screen with indeterminate input before paste.
  }) }),
  busy: Object.freeze({ required: true, members: Object.freeze({
    source: 'required',
    queuedPromptsInTurn: 'required',
    transcript: 'optional',
    statuslineActivity: 'optional',
  }) }),
  context: Object.freeze({ required: true, members: Object.freeze({
    readUsageSample: 'required',
    usageSampleExpires: 'required',
    usageFacts: 'required',
    // true when usageFacts().contextWindow is the full window the session runs at (not a reduced ceiling).
    exactUsageWindow: 'required',
    compactionTriggerTokens: 'optional', // Estimated input-token count for automatic compaction, or null.
    contextWindowFor: 'required',
    thresholdKeys: 'required',
    readModelWindows: 'optional',
    readDefaultModel: 'optional',
    statusLine: 'optional',
  }) }),
  health: Object.freeze({ required: true, members: Object.freeze({
    screen: 'optional',
    hookHealth: 'optional', // Normalized rate-limit hooks may supply quota_pool matching usage.healthQuota pool IDs.
    toolWatchdog: 'optional',
    turnFailure: 'optional', // Source and allowed normalized errors for recorded turn failures.
    noticeRules: 'optional',
  }) }),
  usage: Object.freeze({ required: false, members: Object.freeze({
    // Standard windows and optional pools. readRecordedSamples returns the
    // latest evidence per credential in a session group, including no-quota evidence.
    accountQuota: 'optional',
    transcript: 'optional',
    legacyAccountRecord: 'optional', // Takes { env, credential } for an empty credential bucket.
    healthQuota: 'optional', // Run-scoped observation with standard windows and optional named pools.
  }) }),
  switch: Object.freeze({ required: true, members: Object.freeze({
    command: 'required',
    exitsProcess: 'required',
    clearFiresSessionStart: 'optional',
    clearSourceMarker: 'optional',
  }) }),
  hooks: Object.freeze({
    required: true,
    members: Object.freeze({
      sessionIdEnv: 'optional',
      // Whole-chain SessionStart budget (ms) for a runtime that runs every shard in one hook process.
      sessionStartBudgetMs: 'optional',
      sync: 'required',
      syncPolicy: 'required',
      optedIn: 'optional',
      ready: 'required',
      trust: 'optional',
      stage: 'optional',
      writeConfig: 'optional',
      installHooks: 'optional',
      normalize: 'required',
      output: 'required',
      toolInput: 'optional',
      mainSession: 'optional',
      readSessionSource: 'optional',
      toolGuard: 'optional',
    }),
  }),
});
