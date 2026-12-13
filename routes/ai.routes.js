import { monitor, dashboard } from "../services/aiMetrics.js";
import { authenticateJWT } from "../middleware/auth.js";
import { requirePermission } from "../middleware/permissions.js";
import { answerRequest } from "../services/aiRequest.js";
import { feedback } from "../services/aiFeedback.js";
import express from "express";
import { aiChatLimiter } from "../middleware/security.js";
import { optionalAuth } from "../middleware/auth.js";
import * as aiController from "../controllers/ai.controller.js";

const router = express.Router();

// Health Check
router.get("/health", aiController.getHealth);
router.get("/metrics", authenticateJWT, requirePermission("settings", "read"), dashboard);

// Chat Endpoint: optionalAuth to identify user, rate limited
router.post("/chat", optionalAuth, aiChatLimiter, answerRequest, monitor, aiController.chat);

// Phase two of a two-phase answer (model picks + reasons)
router.post("/chat/rank", aiChatLimiter, answerRequest, monitor, aiController.rankChatTurn);
router.post("/chat/selection", aiChatLimiter, answerRequest, aiController.chatSelection);
router.post("/chat/feedback", aiChatLimiter, feedback);

// Natural language search -> structured filters, rate limited
router.post("/parse-search", aiChatLimiter, aiController.parseSearch);

export default router;
