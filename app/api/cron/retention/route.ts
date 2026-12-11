import { getStore } from "@/lib/db";
import { errorResponse, hasSecret } from "@/lib/http";
import { RETENTION } from "@/lib/privacy";

export const maxDuration = 60;

const DAY = 86_400_000;

/**
 * Daily retention job (vercel.json). Erases bot logs, original bill photos and spoken reply clips once their
 * period in lib/privacy.ts has passed, so data isn't kept longer than the notice says.
 */
export async function GET(req: Request) {
  if (!hasSecret(req)) return Response.json({ error: "Unauthorized" }, { status: 401 });
  try {
    const store = getStore();
    const now = Date.now();
    const runs = await store.purgeAgentRuns(new Date(now - RETENTION.agentRunsDays * DAY).toISOString());
    const photos = await store.purgeBillPhotos(new Date(now - RETENTION.billPhotosDays * DAY).toISOString());
    const clips = await store.purgeVoiceClips(new Date(now - RETENTION.voiceReplyClipsHours * 3_600_000).toISOString());
    console.info("retention", { agent_runs_deleted: runs, bill_photos_deleted: photos, voice_clips_deleted: clips });
    return Response.json({ agent_runs_deleted: runs, bill_photos_deleted: photos, voice_clips_deleted: clips });
  } catch (e) {
    return errorResponse(e);
  }
}
