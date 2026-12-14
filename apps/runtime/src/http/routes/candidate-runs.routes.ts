import {
  CandidateRunSchema,
  CandidateRunsResponseSchema,
  StartCandidateRunBodySchema,
  type ICandidateRun,
} from "@steward/contracts/schemas";
import { ROUTES } from "@steward/contracts/routes";
import { Router, type Request, type Response } from "express";
import { AppError } from "../../core/app-error.js";
import { requireAuth } from "../middleware/auth.js";
import { sendApiError } from "../api-response.js";

export const MOUNTED_ROUTE_KEYS: (keyof typeof ROUTES)[] = [
  "CANDIDATE_RUNS_LIST",
  "CANDIDATE_RUNS_START",
];

export type ICandidateRunsRouteDeps = {
  list: () => ICandidateRun[];
  start: (commitmentRunId: string) => ICandidateRun;
};

export function candidateRunsRoutes(deps: ICandidateRunsRouteDeps): Router {
  const router = Router();
  router[ROUTES.CANDIDATE_RUNS_LIST.method](
    ROUTES.CANDIDATE_RUNS_LIST.path,
    requireAuth(),
    (_req: Request, res: Response): void => {
      res.set("Cache-Control", "no-store");
      res.status(200).json(CandidateRunsResponseSchema.parse({ runs: deps.list() }));
    }
  );
  router[ROUTES.CANDIDATE_RUNS_START.method](
    ROUTES.CANDIDATE_RUNS_START.path,
    requireAuth(),
    (req: Request, res: Response): void => {
      const parsed = StartCandidateRunBodySchema.safeParse(req.body);
      if (!parsed.success) {
        sendApiError(res, 400, "INVALID_BODY", "Expected a current commitment run id");
        return;
      }
      try {
        const run = deps.start(parsed.data.commitmentRunId);
        res.set("Cache-Control", "no-store");
        res.status(202).json(CandidateRunSchema.parse(run));
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        sendApiError(res, 409, "CANDIDATE_UNAVAILABLE", error.message);
      }
    }
  );
  return router;
}
