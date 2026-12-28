import { createClient } from '@supabase/supabase-js';

// Preserve the concrete SDK overload inferred from this repository's client
// creation, rather than evaluating ReturnType on a generic overloaded factory.
function createConfiguredClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Feature flag storage is not configured');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

let client: ReturnType<typeof createConfiguredClient> | undefined;

// Server-only credentials are resolved on the first operation, not module import.
function getClient() {
  return client ??= createConfiguredClient();
}

function checkedRollout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error('Invalid rollout percentage: expected a number between 0 and 100');
  }
  return value;
}

function checkedSegments(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error('Invalid target segments: expected nonempty segment names');
  }
  return value;
}

type Variant = { name: string; weight: number };

function checkedVariants(value: unknown): { variants: Variant[]; totalWeight: number } {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('Invalid variant weights: at least one variant is required');
  }
  const names = new Set<string>();
  let totalWeight = 0;
  for (const variant of value) {
    if (!variant || typeof variant.name !== 'string' || !variant.name.trim() ||
        names.has(variant.name) || typeof variant.weight !== 'number' ||
        !Number.isFinite(variant.weight) || variant.weight < 0) {
      throw new Error('Invalid variant weights or duplicate/empty variant names');
    }
    names.add(variant.name);
    totalWeight += variant.weight;
  }
  if (!Number.isFinite(totalWeight) || totalWeight <= 0) {
    throw new Error('Invalid variant weights: positive finite total required');
  }
  return { variants: value as Variant[], totalWeight };
}

export interface FeatureFlag {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  rolloutPercentage: number;
  targetSegments: string[];
  createdAt: string;
  updatedAt: string;
}

export interface ABTest {
  id: string;
  name: string;
  variants: { name: string; weight: number }[];
  winner?: string;
  startDate: string;
  endDate?: string;
}

// Get feature flag
export async function getFeatureFlag(name: string, userId?: string) {
  try {
    const { data, error } = await getClient()
      .from('feature_flags')
      .select('*')
      .eq('name', name)
      .single();

    if (error) throw error;

    if (!data || typeof data.enabled !== 'boolean') throw new Error('Invalid feature flag state');
    if (!data.enabled) return { enabled: false, value: false };

    const rollout = checkedRollout(data.rollout_percentage);
    const segments = checkedSegments(data.target_segments ?? []);
    const hasUser = typeof userId === 'string' && userId.trim().length > 0;

    // Restricted releases require an identified subject. Missing identity is not
    // membership, and the current deterministic bucket assignment stays stable.
    if (rollout === 0 || (!hasUser && (rollout < 100 || segments.length > 0))) {
      return { enabled: false, value: false };
    }
    if (hasUser && simpleHash(userId! + name) % 100 >= rollout) {
      return { enabled: false, value: false };
    }

    if (segments.length > 0) {
      const { data: userData, error: userError } = await getClient()
        .from('users')
        .select('segment')
        .eq('id', userId!)
        .maybeSingle();

      if (userError) throw userError;
      if (!userData || !segments.includes(userData.segment)) {
        return { enabled: false, value: false };
      }
    }

    return { enabled: true, value: data.value ?? true };
  } catch (error: any) {
    throw new Error(`Get feature flag error: ${error?.message || 'Unknown error'}`);
  }
}

// Set feature flag
export async function setFeatureFlag(name: string, enabled: boolean, options?: {
  rolloutPercentage?: number;
  targetSegments?: string[];
  value?: any;
}) {
  try {
    const rollout = checkedRollout(options?.rolloutPercentage ?? 100);
    const segments = checkedSegments(options?.targetSegments ?? []);
    const { data, error } = await getClient()
      .from('feature_flags')
      .upsert({
        name,
        enabled,
        rollout_percentage: rollout,
        target_segments: segments,
        value: options?.value,
        updated_at: new Date().toISOString(),
      })
      .select()
      .single();

    if (error) throw error;
    return data;
  } catch (error: any) {
    throw new Error(`Set feature flag error: ${error?.message || 'Unknown error'}`);
  }
}

// Get AI model selection based on flags
export async function getAIModel(userId?: string) {
  try {
    const flag = await getFeatureFlag('ai_model', userId);
    if (flag.enabled) {
      return typeof flag.value === 'string' && flag.value.trim() ? flag.value : 'gpt-4-turbo-preview';
    }
    return 'gpt-3.5-turbo';
  } catch (error: any) {
    throw new Error(`Get AI model error: ${error?.message || 'Unknown error'}`);
  }
}

// Get cost limits
export async function getCostLimits(userId?: string) {
  try {
    const flag = await getFeatureFlag('cost_limits', userId);
    if (flag.enabled) {
      const limits = flag.value;
      if (limits === true) return { daily: 100, monthly: 2000 };
      if (limits && typeof limits === 'object' && Number.isFinite(limits.daily) &&
          limits.daily >= 0 && Number.isFinite(limits.monthly) && limits.monthly >= 0) return limits;
      throw new Error('Invalid cost limit configuration');
    }
    return { daily: 10, monthly: 100 };
  } catch (error: any) {
    throw new Error(`Get cost limits error: ${error?.message || 'Unknown error'}`);
  }
}

// Get quality monitoring settings
export async function getQualityMonitoring(userId?: string) {
  try {
    const flag = await getFeatureFlag('quality_monitoring', userId);
    if (flag.enabled) {
      const settings = flag.value;
      if (settings === true) return { enabled: true, threshold: 0.8 };
      if (settings && typeof settings === 'object' && typeof settings.enabled === 'boolean' &&
          Number.isFinite(settings.threshold) && settings.threshold >= 0 && settings.threshold <= 1) return settings;
      throw new Error('Invalid quality monitoring configuration');
    }
    return { enabled: false, threshold: 0.5 };
  } catch (error: any) {
    throw new Error(`Get quality monitoring error: ${error?.message || 'Unknown error'}`);
  }
}

// Start A/B test
export async function startABTest(name: string, variants: { name: string; weight: number }[]) {
  try {
    const checked = checkedVariants(variants);
    const { data, error } = await getClient()
      .from('ab_tests')
      .insert({
        name,
        variants: checked.variants,
        start_date: new Date().toISOString(),
      })
      .select()
      .single();

    if (error) throw error;
    return data;
  } catch (error: any) {
    throw new Error(`Start A/B test error: ${error?.message || 'Unknown error'}`);
  }
}

// Get A/B test variant
export async function getABTestVariant(testName: string, userId: string) {
  try {
    const { data: test, error: testError } = await getClient()
      .from('ab_tests')
      .select('*')
      .eq('name', testName)
      .single();

    if (testError) throw testError;

    if (!test || typeof userId !== 'string' || !userId.trim()) throw new Error('Experiment subject or definition is missing');
    const hash = simpleHash(userId + testName);
    const { totalWeight, variants } = checkedVariants(test.variants);
    let cumulative = 0;
    const bucket = hash % totalWeight;

    for (const variant of variants) {
      cumulative += variant.weight;
      if (variant.weight > 0 && bucket < cumulative) {
        return variant.name;
      }
    }

    throw new Error('Experiment bucket could not be allocated');
  } catch (error: any) {
    throw new Error(`Get A/B test variant error: ${error?.message || 'Unknown error'}`);
  }
}

// Track A/B test conversion
export async function trackConversion(testName: string, userId: string, variant: string) {
  try {
    const { error } = await getClient()
      .from('ab_test_conversions')
      .insert({
        test_name: testName,
        user_id: userId,
        variant,
        timestamp: new Date().toISOString(),
      });

    if (error) throw error;
    return { success: true };
  } catch (error: any) {
    throw new Error(`Track conversion error: ${error?.message || 'Unknown error'}`);
  }
}

// Get A/B test results
export async function getABTestResults(testName: string) {
  try {
    const { data: conversions, error } = await getClient()
      .from('ab_test_conversions')
      .select('*')
      .eq('test_name', testName);

    if (error) throw error;

    const results: Record<string, number> = {};
    for (const conv of conversions || []) {
      results[conv.variant] = (results[conv.variant] || 0) + 1;
    }

    return { testName, results, totalConversions: conversions?.length || 0 };
  } catch (error: any) {
    throw new Error(`Get A/B test results error: ${error?.message || 'Unknown error'}`);
  }
}

// Simple hash function
function simpleHash(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash);
}

// List all feature flags
export async function listFeatureFlags() {
  try {
    const { data, error } = await getClient()
      .from('feature_flags')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) throw error;
    return data;
  } catch (error: any) {
    throw new Error(`List feature flags error: ${error?.message || 'Unknown error'}`);
  }
}

// Delete feature flag
export async function deleteFeatureFlag(name: string) {
  try {
    const { error } = await getClient()
      .from('feature_flags')
      .delete()
      .eq('name', name);

    if (error) throw error;
    return { success: true };
  } catch (error: any) {
    throw new Error(`Delete feature flag error: ${error?.message || 'Unknown error'}`);
  }
}
