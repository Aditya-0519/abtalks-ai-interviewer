import { Router } from "express";

import {
  getInterviewSessionController,
  interviewController,
} from "../controllers/interview.controller.js";
import { provenanceMiddleware } from "../middleware/provenance.middleware.js";

const router = Router();

router.post("/", provenanceMiddleware, interviewController);

router.get("/:sessionId", getInterviewSessionController);

export default router;