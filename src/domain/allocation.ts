import { z } from 'zod';
import type { TaskCategory } from './autonomy.ts';

export const ALLOCATION_BUCKETS = ['feature', 'maintenance', 'cost'] as const;
export type AllocationBucket = (typeof ALLOCATION_BUCKETS)[number];
/** Target share of new work per bucket, in whole percent adding up to 100. */
export type Allocation = Readonly<Record<AllocationBucket, number>>;
export type BucketCounts = Readonly<Record<AllocationBucket, number>>;

/** Starts older than this no longer count toward a project's shares. */
export const ALLOCATION_WINDOW_DAYS = 7;

const percent = z.number().int().min(0).max(100);
const allocationSchema = z.strictObject({ feature: percent, maintenance: percent, cost: percent })
  .refine((a) => a.feature + a.maintenance + a.cost === 100, 'allocation must add up to 100');

export function parseAllocation(input: unknown): Allocation {
  return allocationSchema.parse(input);
}

export function bucketOf(category: TaskCategory): AllocationBucket {
  if (category === 'feature' || category === 'architecture') return 'feature';
  if (category === 'cost') return 'cost';
  return 'maintenance';
}
