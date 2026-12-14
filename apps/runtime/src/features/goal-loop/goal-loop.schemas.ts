import { z } from "zod";

const EvidenceSchema = z.array(z.string().trim().min(1).max(300)).min(1).max(8);

export const GoalLoopSelectionSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("work"),
      title: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .regex(/^[^\r\n]+$/),
      reason: z.string().trim().min(1).max(500),
      evidence: EvidenceSchema,
      task: z.string().trim().min(1).max(1_000),
      acceptanceCriteria: z.array(z.string().trim().min(1).max(300)).min(1).max(5),
    })
    .strict(),
  z
    .object({
      status: z.literal("none"),
      reason: z.string().trim().min(1).max(500),
      evidence: EvidenceSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal("blocked"),
      reason: z.string().trim().min(1).max(500),
      evidence: EvidenceSchema,
    })
    .strict(),
]);

export type IGoalLoopSelection = z.infer<typeof GoalLoopSelectionSchema>;
