export type SmartRoutingTaskMode = 'design' | 'implement' | 'smart';

export type SmartRoutingModelRef = {
  provider: string;
  configId?: string;
  model: string;
};

export type SmartRoutingModelPricing = {
  inputPer1M?: number;
  outputPer1M?: number;
};

export type SmartRoutingRole =
  | SmartRoutingModelRef
  | SmartRoutingModelRef[];

export type SmartRoutingConfig = {
  enabled?: boolean;
  roles?: {
    design?: SmartRoutingRole;
    implement?: SmartRoutingRole;
    classifier?: SmartRoutingRole;
  };
  virtualModels?: {
    smart?: string;
  };
  defaultMode?: 'legacy' | 'smart';
  guidance?: {
    injectPlan?: boolean;
    lazyPlan?: boolean;
    maxPlanTokens?: number;
    maxDesignCallsPerSession?: number;
    maxDesignCallsPerRequest?: number;
    escalateAfterFailures?: number;
    failurePatterns?: string[];
  };
  session?: {
    ttlSeconds?: number;
    maxSessions?: number;
    idHeaders?: string[];
  };
  budget?: {
    maxCostUSDPerSession?: number;
  };
  modelPricing?: Record<string, SmartRoutingModelPricing>;
};

export type SmartEndpoint = 'chatComplete' | 'messages';
