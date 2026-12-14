import { describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response, Router } from "express";
import { ROUTES } from "@steward/contracts/routes";
import type { ICandidateRun } from "@steward/contracts/schemas";
import { AppError } from "../../core/app-error.js";
import { candidateRunsRoutes } from "./candidate-runs.routes.js";

vi.mock("../middleware/auth.js", () => ({
  requireAuth:
    () =>
    (_req: Request, _res: Response, next: NextFunction): void =>
      next(),
}));

type IRouteHandler = (req: Request, res: Response, next: NextFunction) => unknown;
type IRouteLayer = {
  route?: {
    path: string;
    methods: { get?: boolean; post?: boolean };
    stack: Array<{ handle: IRouteHandler }>;
  };
};

function handler(router: Router, method: "get" | "post"): IRouteHandler {
  const stack = (router as unknown as { stack: IRouteLayer[] }).stack;
  const path =
    method === "get" ? ROUTES.CANDIDATE_RUNS_LIST.path : ROUTES.CANDIDATE_RUNS_START.path;
  const found = stack.find(
    (layer) => layer.route?.path === path && layer.route.methods[method]
  )?.route;
  if (!found) throw new Error("Candidate route was not mounted");
  const last = found.stack.at(-1)?.handle;
  if (!last) throw new Error("Candidate route has no handler");
  return last;
}

function invoke(
  method: "get" | "post",
  body: unknown,
  start: (id: string) => ICandidateRun
): {
  status: number;
  body: unknown;
} {
  let status = 0;
  let responseBody: unknown;
  const response = {
    set: (): Response => response,
    status: (code: number): Response => {
      status = code;
      return response;
    },
    json: (value: unknown): Response => {
      responseBody = value;
      return response;
    },
  } as unknown as Response;
  handler(candidateRunsRoutes({ list: () => [], start }), method)(
    { body } as Request,
    response,
    () => undefined
  );
  return { status, body: responseBody };
}

describe("candidate runs HTTP contract", () => {
  it("requires a run id and rejects stale recommendations before an agent can start", () => {
    const start = vi.fn((): ICandidateRun => {
      throw new AppError("Recommendation is no longer current.", "ERR_NEXT_COMMITMENT_STATE");
    });
    expect(invoke("post", {}, start).status).toBe(400);
    expect(start).not.toHaveBeenCalled();

    const response = invoke(
      "post",
      {
        commitmentRunId: "e7f703c8-6537-4b43-a71c-3d4dcc215c51",
      },
      start
    );
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: "CANDIDATE_UNAVAILABLE" } });
  });

  it("returns an empty per-project history before any candidate runs", () => {
    const response = invoke("get", undefined, () => {
      throw new Error("unused");
    });
    expect(response).toEqual({ status: 200, body: { runs: [] } });
  });
});
