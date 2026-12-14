import { createServer, type Server } from "node:http";
import { Router } from "express";
import { describe, expect, it } from "vitest";
import { ROUTES } from "@steward/contracts/routes";
import { HealthResponseSchema } from "@steward/contracts/schemas";
import { createExpressApp, type ICreateExpressAppRouters } from "./app.js";
import { type IConfigRouteDeps } from "./routes/config.routes.js";

function createRouters(): ICreateExpressAppRouters {
  return {
    runtimeRouter: Router(),
    inboxRouter: Router(),
    itemsRouter: Router(),
    rulesRouter: Router(),
    findingsRouter: Router(),
    scanningRouter: Router(),
    documentationRefreshRouter: Router(),
    nextCommitmentRouter: Router(),
    candidateRunsRouter: Router(),
  };
}

function createConfigDeps(): IConfigRouteDeps {
  return {
    getRuntimeStatus: () => ({ state: "needs-config" }),
    runActivation: async () => undefined,
    readConfig: () => null,
    writeConfig: () => undefined,
    configSchemaVersion: 1,
    featureFlagsDefaults: {},
  };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected HTTP server to listen on a TCP port");
  }
  return address.port;
}

async function close(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

describe("createExpressApp", () => {
  it.each(["malformed-json-request", undefined])(
    "correlates malformed JSON errors with a request ID (incoming: %s)",
    async (incomingRequestId) => {
      const app = createExpressApp({
        getRuntimeStatus: () => ({
          pid: process.pid,
          state: "needs-config",
          startedAt: Date.now(),
          lastHeartbeatAt: Date.now(),
          lastError: null,
        }),
        routers: createRouters(),
        configDeps: createConfigDeps(),
      });
      const server = createServer(app);

      try {
        const port = await listen(server);
        const headers = new Headers({ "Content-Type": "application/json" });
        if (incomingRequestId !== undefined) headers.set("X-Request-Id", incomingRequestId);
        const response = await fetch(`http://127.0.0.1:${port}${ROUTES.CONFIG_UPDATE.path}`, {
          method: "PATCH",
          headers,
          body: '{"ruleSources":',
        });

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
          error: { code: "INVALID_BODY", message: "Invalid JSON body" },
        });
        const requestId = response.headers.get("x-request-id");
        if (incomingRequestId !== undefined) {
          expect(requestId).toBe(incomingRequestId);
        } else {
          expect(requestId).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
          );
        }

        const health = await fetch(`http://127.0.0.1:${port}${ROUTES.HEALTH.path}`);
        expect(health.status).toBe(200);
        expect(HealthResponseSchema.parse(await health.json()).ok).toBe(true);
      } finally {
        await close(server);
      }
    }
  );

  it("starts under Express 5 and handles preflight OPTIONS requests across routes", async () => {
    const app = createExpressApp({
      getRuntimeStatus: () => ({
        pid: process.pid,
        state: "needs-config",
        startedAt: Date.now(),
        lastHeartbeatAt: Date.now(),
        lastError: null,
      }),
      routers: createRouters(),
      configDeps: createConfigDeps(),
    });
    const server = createServer(app);

    try {
      const port = await listen(server);
      const response = await fetch(`http://127.0.0.1:${port}/v1/example`, {
        method: "OPTIONS",
        headers: {
          Origin: "http://localhost:1420",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "authorization,content-type,x-request-id",
        },
      });

      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:1420");
      expect(response.headers.get("access-control-allow-methods")).toBe(
        "GET, POST, PATCH, OPTIONS"
      );
      expect(response.headers.get("access-control-allow-headers")).toBe(
        "Authorization, Content-Type, X-Request-Id"
      );
    } finally {
      await close(server);
    }
  });

  it("accepts the complete canonical router set including manual review routes", () => {
    const app = createExpressApp({
      getRuntimeStatus: () => ({
        pid: 1,
        state: "running",
        startedAt: 1,
        lastHeartbeatAt: 1,
        lastError: null,
      }),
      routers: createRouters(),
      configDeps: createConfigDeps(),
    });

    expect(app).toBeDefined();
  });
});
