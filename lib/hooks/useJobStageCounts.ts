"use client";

import { useEffect, useRef } from "react";
import { supabase } from "@/lib/supabase/client";
import { pollUntilStopped } from "@/lib/hooks/pollUntilStopped";
import {
    stageCountsToStages,
    type JobStageCounts,
} from "@/lib/enrichment/stageCounts";
import type { PipelineJob, PipelineStageKey, PipelineStageState } from "@/lib/pipeline/types";

const DEFAULT_POLL_MS = 1500;

export type JobStageCountsUpdate = {
    stages: Partial<Record<PipelineStageKey, PipelineStageState>>;
    cost?: number;
    pipelineMode?: string;
};

/**
 * Hydrate stage counters from get_job_stage_counts(job_id) — the spreadsheet
 * tables are the source of truth for stage progression. jobs.stages JSONB is a
 * deprecated write path (large-value updates were a row-lock hotspot) and its
 * stored values are stale for workflow runs, so the UI must never rely on it.
 *
 * Polls while the job is active, each time waiting for the last answer first
 * (big jobs take longer than the interval, and overlapping calls slow each other
 * down); when the job is idle
 * (completed / paused / failed) the counts are static, so it takes a single
 * snapshot instead. A status flip (e.g. auto-resume) re-runs the effect and
 * resumes polling.
 */
export function useJobStageCounts(
    jobId: string | null,
    opts: {
        enabled?: boolean;
        intervalMs?: number;
        jobRunning?: boolean;
        jobCompleted?: boolean;
        priorStages?: Record<string, PipelineStageState> | null;
        /** Job skip options — lets the mapper mark skipped stages and pick real denominators. */
        job?: Pick<
            PipelineJob,
            "skipFounderFinder" | "skipEmailFinder" | "skipVerification" | "personalizeFirstLine" | "columnMapping"
        > | null;
        onUpdate: (update: JobStageCountsUpdate) => void;
    }
) {
    const onUpdateRef = useRef(opts.onUpdate);
    onUpdateRef.current = opts.onUpdate;
    const priorRef = useRef(opts.priorStages);
    priorRef.current = opts.priorStages;
    const jobRef = useRef(opts.job);
    jobRef.current = opts.job;

    const enabled = opts.enabled !== false && Boolean(jobId);
    const intervalMs = opts.intervalMs ?? DEFAULT_POLL_MS;
    const jobRunning = opts.jobRunning === true;
    const jobCompleted = opts.jobCompleted === true;

    useEffect(() => {
        if (!enabled || !jobId) return;

        let cancelled = false;

        const tick = async () => {
            const { data, error } = await supabase.rpc("get_job_stage_counts", {
                p_job_id: jobId,
            });
            if (cancelled || error || !data) {
                if (error) {
                    console.warn("[useJobStageCounts]", error.message);
                }
                return;
            }
            const counts = data as JobStageCounts;
            const stages = stageCountsToStages(counts, priorRef.current as PipelineJob["stages"], {
                jobRunning,
                jobCompleted,
                job: jobRef.current ?? null,
            });
            onUpdateRef.current({
                stages,
                cost: typeof counts.jobCost === "number" ? Number(counts.jobCost) : undefined,
                pipelineMode: counts.pipelineMode,
            });
        };

        // Idle jobs (completed/paused/failed) have static counts — one snapshot.
        if (!jobRunning) {
            void tick();
            return () => {
                cancelled = true;
            };
        }

        const stopPolling = pollUntilStopped(tick, intervalMs);
        return () => {
            cancelled = true;
            stopPolling();
        };
    }, [enabled, jobId, intervalMs, jobRunning, jobCompleted]);
}
