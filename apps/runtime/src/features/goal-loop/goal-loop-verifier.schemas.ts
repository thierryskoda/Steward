import { z } from "zod";

export const GoalLoopPackageScriptsSchema = z.object({
  scripts: z.object({ "verify:fast": z.string().min(1) }).passthrough(),
});
