import express from "express";
import { getRegisteredAgentTypes } from "./core/registry";

export const agentRouter = express.Router();

/** Read-only: agents run only through channels that can ask for confirmation. */
agentRouter.get("/api/agent/list", (_req, res) => {
  res.json({ agents: getRegisteredAgentTypes() });
});
