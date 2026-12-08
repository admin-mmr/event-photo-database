import { z } from 'zod';

/**
 * Find Me contracts (dev plan M2; PRD §5, §7). Demo fast-path scope
 * (2026-06-12): search + gallery only — feedback, enrollment, and the
 * minor/guardian consent flow land with M3/M4.
 */

// ── Gallery (GET /api/events/:id/photos) ─────────────────────────────────────

export const GalleryPhotoSchema = z.object({
  photoId: z.string(),
  name: z.string().default(''),
  /** Short-lived V4 signed URL for the thumbnail (always present). */
  thumbUrl: z.string(),
  /** Full-size `web` derivative URL. Optional: the gallery list omits it (it's
   *  signed lazily when a photo is opened in the lightbox). Find Me results
   *  still include it inline. */
  webUrl: z.string().optional(),
  /** Capture time (CAPTURE_TIME_SORT_DESIGN), ISO-8601 zone-less wall-clock,
   *  e.g. "2026-06-20T14:30:52". Null when no time tier resolved. */
  takenAt: z.string().nullable().default(null),
  /** Which tier produced takenAt: "exif" | "drive_exif" | "created" |
   *  "modified" | "none". Lets the UI flag best-guesses ("approx"). */
  takenAtSource: z.string().default(''),
  /** Upload/added time = the photo's Drive createdTime (ISO-8601). Powers the
   *  gallery's newest-first default sort. Null for photos indexed before the
   *  field existed (until a reindex backfills it). */
  addedAt: z.string().nullable().default(null),
});
export type GalleryPhoto = z.infer<typeof GalleryPhotoSchema>;

/** GET /api/events/:id/photos/:photoId/web — lazily signed full-size URL. */
export const PhotoWebUrlResponseSchema = z.object({
  ok: z.literal(true),
  photoId: z.string(),
  webUrl: z.string(),
});
export type PhotoWebUrlResponse = z.infer<typeof PhotoWebUrlResponseSchema>;

/** One club/tag folder of an event, with how many gallery photos it holds.
 *  Written by the indexer (`events.galleryFolders`); feeds the gallery's
 *  club/tag filter menus. `tag` is '' for photos filed directly under a club. */
export const GalleryFolderSchema = z.object({
  clubName: z.string(),
  tag: z.string().default(''),
  count: z.number().int().nonnegative().default(0),
});
export type GalleryFolder = z.infer<typeof GalleryFolderSchema>;

export const ListPhotosResponseSchema = z.object({
  ok: z.literal(true),
  eventId: z.string(),
  /** Human-readable event name (from Drive folder / master Sheet). Empty when
   *  the event has no name yet — the UI applies its own fallback (B5). */
  eventName: z.string().default(''),
  photos: z.array(GalleryPhotoSchema),
  /** Opaque cursor for the next page (the last photoId of this page), or null
   *  when this is the final page. Pass it back as `?cursor=` to fetch more. */
  nextCursor: z.string().nullable().default(null),
  /** The event's club/tag folders, for the filter menus. Empty until the event
   *  is (re)indexed by an indexer that records them. */
  folders: z.array(GalleryFolderSchema).default([]),
});
export type ListPhotosResponse = z.infer<typeof ListPhotosResponseSchema>;

// ── Batch download (POST /api/events/:id/download → application/zip) ──────────

/** Hard cap on photos per ZIP request — bounds server memory/time and the
 *  client-side blob. Realistic selections are dozens; large galleries should
 *  download in batches. Revisit with streaming-to-disk if this becomes a
 *  limit users hit (see B1 follow-up note). */
export const MAX_DOWNLOAD_PHOTOS = 200;

export const DownloadRequestSchema = z.object({
  photoIds: z.array(z.string().min(1)).min(1).max(MAX_DOWNLOAD_PHOTOS),
});
export type DownloadRequest = z.infer<typeof DownloadRequestSchema>;

/**
 * Response of POST /api/events/:id/download. The endpoint no longer streams a
 * server-assembled ZIP (which proxied every original byte through Cloud Run +
 * the Firebase Hosting `/api/**` rewrite, billing them as Hosting egress).
 * Instead it returns short-lived signed GCS URLs and the client assembles the
 * ZIP in the browser, so the heavy bytes flow GCS → browser directly. One call
 * signs the whole selection (keeps the dedicated bulk-download rate budget).
 */
export const SignedOriginalSchema = z.object({
  photoId: z.string(),
  url: z.string().url(),
  filename: z.string(),
});
export type SignedOriginal = z.infer<typeof SignedOriginalSchema>;

export const DownloadSignResponseSchema = z.object({
  ok: z.literal(true),
  files: z.array(SignedOriginalSchema),
});
export type DownloadSignResponse = z.infer<typeof DownloadSignResponseSchema>;

// ── Admin delete (POST /api/events/:id/photos/delete) ────────────────────────

/** Hard cap on photos per delete request — bounds the Drive/GCS/Firestore
 *  fan-out per call. Admins remove a handful of mistakes at a time. */
export const MAX_DELETE_PHOTOS = 200;

/** Body for the admin "remove these photos" action. */
export const DeletePhotosRequestSchema = z.object({
  photoIds: z.array(z.string().min(1)).min(1).max(MAX_DELETE_PHOTOS),
});
export type DeletePhotosRequest = z.infer<typeof DeletePhotosRequestSchema>;

export const DeletePhotosResponseSchema = z.object({
  ok: z.literal(true),
  eventId: z.string(),
  /** photoIds fully removed: Drive original trashed + index doc + derivatives. */
  deleted: z.array(z.string()),
  /** photoIds that could not be deleted, each with a short reason. */
  failed: z
    .array(z.object({ photoId: z.string(), reason: z.string() }))
    .default([]),
  /** Indexer execution name if a re-index was triggered to refresh Find Me,
   *  else null (nothing deleted, or the trigger failed — non-fatal). */
  reindex: z.string().nullable().default(null),
  /** Set when no re-index was started because one is already in flight for the
   *  event (`reindex` is then null). That run, or the next index-scan tick,
   *  picks up the deletion. Optional so an older api still parses. */
  reindexSkipped: z.literal('already_running').optional(),
});
export type DeletePhotosResponse = z.infer<typeof DeletePhotosResponseSchema>;

// ── Searcher name (required at search time; FR — guest identification) ────────

/** Max length for the searcher/guest display name captured at search time. */
export const SEARCHER_NAME_MAX = 120;

/**
 * Searcher name validator: trimmed, non-empty, length-bounded. Find Me is open
 * to anonymous guests, who have no account email — so every search must carry a
 * name we can put in the admin alert. Required for members too (captured once in
 * the consent step), so the alert is always attributable.
 */
export const SearcherNameSchema = z
  .string()
  .trim()
  .min(1, 'Please enter your name')
  .max(SEARCHER_NAME_MAX, `Name must be ${SEARCHER_NAME_MAX} characters or fewer`);

// ── Search (POST /api/findme/search, multipart) ──────────────────────────────

/** Max reference selfies per search (§1.1 centroid query). Bounds the matcher
 *  work and the multipart payload; the client caps its picker to match. */
export const FINDME_MAX_REFERENCE_IMAGES = 5;

/**
 * Per-file cap on a reference selfie, enforced by the api on `/findme/search`
 * and `/findme/selfie-check` (413 `file_too_large` past it).
 *
 * Deliberately NOT raised to fit 48 MP phone photos: multer holds uploads in
 * memory, so this × FINDME_MAX_REFERENCE_IMAGES × the api's concurrency is a
 * memory bound, and Cloud Run caps a whole HTTP/1 request at 32 MiB anyway. The
 * web client downscales big picks instead — a face needs nowhere near this.
 */
export const FINDME_MAX_FILE_BYTES = 15 * 1024 * 1024;

/**
 * Where a result came from: the normal set above the cutoff, or the one bounded
 * "see more" step just below it (EVAL_FEEDBACK_LOOP.md §4b). Recorded on each
 * vote so eval can score the two bands separately — votes in the expanded band
 * sit at the decision boundary, which is where a cutoff is actually tuned.
 */
export const MatchTierSchema = z.enum(['default', 'expanded']);
export type MatchTier = z.infer<typeof MatchTierSchema>;

export const MatchResultSchema = z.object({
  photoId: z.string(),
  /** Fused score (or single-signal score in face/person mode). */
  score: z.number(),
  faceScore: z.number().nullable(),
  personScore: z.number().nullable(),
  thumbUrl: z.string(),
  webUrl: z.string(),
  /** 'expanded' = revealed by "see more" (scored just under the cutoff).
   *  Absent means a normal result above the cutoff. */
  tier: MatchTierSchema.optional(),
});
export type MatchResult = z.infer<typeof MatchResultSchema>;

/**
 * Retrieval-algorithm generation tag. Stamped on every search run and
 * denormalized onto each feedback vote so the eval feedback loop can separate
 * votes cast under the current pipeline (multi-selfie centroid §1.1, PRF §1.2,
 * T-norm §1.3) from pre-improvement votes. This matters because the old ranker
 * surfaced weaker matches, so its votes carry a much higher "not me" rate
 * (~32% vs ~8% for face on the current pipeline) that does NOT reflect today's
 * quality — mixing the two eras confounds any judged-precision measurement.
 *
 * Bump this whenever a change materially alters ranking (new embedder, fusion
 * weights, threshold, a new signal). The date+feature form keeps it sortable
 * and self-documenting.
 *
 * History: 2026.07-tnorm-multiref-prf (T-norm z≥4.0) → 2026.09-tnorm45 (z≥4.5;
 * also the first tag after real yolov8n person crops and anchor suggestions
 * went live, neither of which bumped it). Filter an export with
 * `--search-version 2026.09` to measure only votes cast at the new cutoff.
 *
 * Since 2026-09 (quality plan Item 23) this is only the GENERATION: the stored
 * `algo.version` is `<generation>+<fingerprint>`, where the fingerprint hashes
 * the config the search actually ran with (`algo.config`: model + index
 * geometry, T-norm, cutoff, fusion weights, …; see api `searchVersion.ts`).
 * A config change now changes the tag by itself, so it can never go stale the
 * way this constant did for two months. The prefix filter above still works.
 */
export const SEARCH_ALGO_VERSION = '2026.09-tnorm45-multiref-prf';

/** What `algo.version`'s fingerprint is derived from. Every field is what the
 *  MATCHER reported applying, never what the api asked for; null = not reported
 *  (an older matcher, or a mode where the knob does not apply). */
export const SearchConfigSchema = z.object({
  modelVersion: z.string().nullable(),
  indexModelVersion: z.string().nullable(),
  tnorm: z.boolean(),
  cutoff: z.number().nullable(),
  wFace: z.number().nullable(),
  wPerson: z.number().nullable(),
  timeConditional: z.boolean().nullable(),
  faceQualityWeight: z.number(),
  anchorPersonMode: z.string().nullable(),
});
export type SearchConfig = z.infer<typeof SearchConfigSchema>;

/**
 * Descriptor of the retrieval algorithm that produced a set of results. The
 * boolean/count knobs let the eval filter precisely (e.g. "T-norm votes only");
 * `version` is the coarse generation tag for quick grouping.
 */
export const SearchAlgoSchema = z.object({
  version: z.string(),
  /** T-norm cohort score normalization applied (§1.3, api FINDME_TNORM). */
  tnorm: z.boolean(),
  /** Pseudo-relevance feedback folded into the query (§1.2). */
  prf: z.boolean(),
  /** Confirmed photos folded in via PRF (0 when `prf` is false). */
  prfCount: z.number(),
  /** Reference selfies averaged into the centroid query (§1.1). */
  numReferences: z.number(),
  /**
   * Event photos promoted to anchors for this search — an in-domain reference
   * (right camera, right lighting, right outfit) that the user picked from an
   * earlier result set. Defaulted rather than required: `SearchAlgoSchema` is
   * parsed back out of stored `match_runs` / vote documents written before
   * anchors existed, and a required field would fail those.
   */
  anchorCount: z.number().default(0),
  /** Candidate-side face-quality weighting in force (matcher FACE_QUALITY_WEIGHT,
   *  Item 5). 0 = off, which is the default until the offline sweep sets it. */
  faceQualityWeight: z.number().default(0),
  /** The score cutoff results were gated on (matcher MATCHER_NORM_THRESHOLD for
   *  a T-normed search). Null for runs written before it was recorded, and for
   *  face/person modes, which have no cutoff. */
  cutoff: z.number().nullable().default(null),
  /** The ranking config the search ran with, as reported by the matcher; the
   *  `+fingerprint` on `version` is a hash of exactly this. Absent on runs
   *  written before the fingerprint existed. */
  config: SearchConfigSchema.optional(),
});
export type SearchAlgo = z.infer<typeof SearchAlgoSchema>;


/**
 * The result this search nominates as a better reference than the selfie: a
 * confirmed, in-domain, front-facing, near-solo photo of the searcher. Feed its
 * `photoId` back as `anchorPhotoId` to re-search from it — nothing is
 * re-uploaded or re-embedded, the matcher reads the crop out of the index.
 *
 * Always one of the `results` in the same response, so the UI can reuse that
 * entry's signed thumbnail instead of signing another URL.
 */
export const AnchorSuggestionSchema = z.object({
  photoId: z.string(),
  /** 0..1 blend of frontality, face size, solo-ness and match confidence. */
  suitability: z.number(),
  /** The matched face's score in this search (cosine, or z-score under T-norm). */
  faceScore: z.number(),
  /** Faces the indexer found in the photo — 1 means the crop can't be a stranger. */
  faceCount: z.number(),
  facePx: z.number(),
  /** Null when the event was indexed before per-face quality was recorded. */
  frontality: z.number().nullable(),
  faceFrac: z.number().nullable(),
  /** False when the above two are null, i.e. ranked on size/solo-ness alone. */
  qualityKnown: z.boolean(),
});
export type AnchorSuggestion = z.infer<typeof AnchorSuggestionSchema>;

/**
 * Why the matcher refused every face in a reference selfie
 * (matcher/quality.py `reasons`), plus `no_face_detected` for the case where it
 * found none at all. Drives the specific "here's what's wrong with your photo"
 * message instead of a generic "no clear face".
 */
export const SelfieFaceReasonSchema = z.enum([
  'no_face_detected',
  'too_small',
  'too_blurry',
  'low_confidence',
]);
export type SelfieFaceReason = z.infer<typeof SelfieFaceReasonSchema>;

/**
 * Below this `selfieScore`, a selfie is worth commenting on even though it
 * passed every gate.
 *
 * The discrete checks catch FAILURES — no face, too small, too blurry, turned
 * away past 0.55 frontality. They say nothing about mediocre: a face at
 * frontality 0.56, 11% of the frame, just the sharp side of the blur floor
 * clears all of them and still scores ~0.61, and the searcher gets a thin
 * result set with no idea why.
 *
 * PROVISIONAL. Unlike the gates, this number is not backed by judged data — it
 * is set just above that worked example so the case it exists for actually
 * trips. It only ever changes what we SAY, never whether a search runs, so a
 * wrong value costs a needless sentence rather than a lost search. Sweep it
 * against judged labels before letting it gate anything
 * (PEOPLE_RECOGNITION_QUALITY_PLAN.md, same treatment as FACE_QUALITY_WEIGHT).
 */
export const WEAK_SELFIE_SCORE = 0.65;

/**
 * Advisory (non-blocking) problems with the face a search actually used.
 *
 * Same vocabulary as the pick-time `/selfie-check` advisories, minus
 * `multiple_faces` — the census carries the face count itself, so the code
 * would be redundant there. Sharing the codes is deliberate: they come from one
 * `face_advisories()` in matcher/quality.py, so a searcher cannot be warned
 * "turned away" before searching and told nothing after.
 */
export const SelfieFaceWarningSchema = z.enum([
  'face_small_in_frame',
  'not_frontal',
  'slightly_soft',
]);
export type SelfieFaceWarning = z.infer<typeof SelfieFaceWarningSchema>;

/**
 * An array of known codes, silently dropping any the client doesn't recognize.
 *
 * These lists are diagnostics, not payload: a matcher deployed ahead of the api
 * may add a code, and rejecting the whole response over a string we have no
 * wording for would lose the searcher their results. Unknown → ignored.
 */
function knownCodes<T extends string>(
  item: z.ZodType<T>,
): z.ZodType<T[], z.ZodTypeDef, unknown[]> {
  return z
    .array(z.unknown())
    .transform((xs) => xs.filter((x): x is T => item.safeParse(x).success));
}

/**
 * Face census for ONE uploaded reference selfie, in upload order.
 *
 * A reference photo may contain bystanders — a friend in frame, a face on a
 * poster — and the matcher silently queries with only the most confident usable
 * face. That is the right default, but it can pick the wrong person, so the
 * count comes back to the client: more than one face means the searcher is
 * warned that we chose for them, and `selectedFace` lets the UI show which one.
 */
export const ReferenceFacesSchema = z.object({
  /** Faces the detector found in this selfie (usable or not). */
  faces: z.number(),
  /** How many of them passed the quality gate (size / sharpness / confidence). */
  usableFaces: z.number(),
  /** Box of the face this query actually used, as fractions of the image
   *  ([x1, y1, x2, y2], 0–1), or null when no face was usable. */
  selectedFace: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable(),
  /** Advisory problems with the face we queried with — it still worked, but the
   *  searcher should know their reference is weak (matcher/quality.py). */
  selectedWarnings: knownCodes(SelfieFaceWarningSchema).optional(),
  /** Why every face was rejected, when none was usable. Empty otherwise. */
  blockingReasons: knownCodes(SelfieFaceReasonSchema).optional(),
});
export type ReferenceFaces = z.infer<typeof ReferenceFacesSchema>;

export const SearchResponseSchema = z.object({
  ok: z.literal(true),
  eventId: z.string(),
  mode: z.enum(['fused', 'face', 'person']),
  modelVersion: z.string().optional(),
  /** ID of the persisted match_runs doc (feeds the M4 feedback loop). */
  runId: z.string().optional(),
  /** Retrieval algorithm that produced these results (see SEARCH_ALGO_VERSION). */
  algo: SearchAlgoSchema.optional(),
  /** A better reference to re-search from, or null when no result qualifies. */
  anchorSuggestion: AnchorSuggestionSchema.nullable().default(null),
  /** Anchors that were applied to THIS search (echo of the request). */
  anchorPhotoIds: z.array(z.string()).default([]),
  /** Per-selfie face census, so the UI can warn about a group-shot reference.
   *  Optional: an older matcher revision simply doesn't report it. */
  referenceFaces: z.array(ReferenceFacesSchema).optional(),
  results: z.array(MatchResultSchema),
  /** True when "see more" has photos to reveal for this run. Only the fact —
   *  which photos stays server-side until the searcher asks (privacy bound:
   *  every relaxation shows them more photos of other people). */
  canExpand: z.boolean().default(false),
});
export type SearchResponse = z.infer<typeof SearchResponseSchema>;

/**
 * POST /api/findme/runs/:runId/more — the one bounded "see more" step. Returns
 * only the photos NOT already in the run's results (the diff to append), each
 * tagged `tier: 'expanded'`. Calling it again returns the same photos: there is
 * exactly one step per search, never an unbounded loosening.
 */
export const ExpandResultsResponseSchema = z.object({
  ok: z.literal(true),
  runId: z.string(),
  results: z.array(MatchResultSchema),
});
export type ExpandResultsResponse = z.infer<typeof ExpandResultsResponseSchema>;

// ── Selfie quality check (POST /api/findme/selfie-check, multipart) ───────────

/**
 * Verdict for one picked selfie. Produced by face DETECTION only (no embeddings)
 * so it can run the moment the user picks a photo instead of after a search
 * round-trip: "no clear face / you're turned away / two people in frame" is
 * feedback they can act on while the picker is still open.
 */
export const SelfieCheckFileSchema = z.object({
  /** Position in the picked set — the client's handle for this file. */
  index: z.number(),
  filename: z.string().default(''),
  /** False = this photo cannot be searched with; `reasons` says why. */
  usable: z.boolean(),
  /** Hard failures: 'no_face' | 'bad_image' | 'too_small' | 'too_blurry' |
   *  'low_confidence', plus 'multiple_faces'. The last is specific to reference
   *  selfies — a bystander in frame means the searched-for face would be picked
   *  by detector confidence alone, so the photo is refused outright. */
  reasons: z.array(z.string()).default([]),
  /** Non-blocking hints: 'not_frontal' | 'face_small_in_frame' |
   *  'slightly_soft'. `multiple_faces` is NOT here — it is a hard reason. */
  advisories: z.array(z.string()).default([]),
  /** 0..1 suitability as a reference — same ingredients as anchor suitability. */
  selfieScore: z.number(),
  faceCount: z.number().default(0),
  faceScore: z.number().optional(),
  /** Graded face as fractions of the image ([x1, y1, x2, y2], 0–1). Lets the
   *  client crop to it and ask "is this you?" when the face is small in frame.
   *  Absent when nothing was gradeable (no_face / bad_image). */
  faceBox: z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable().optional(),
  frontality: z.number().nullable().default(null),
  faceFrac: z.number().optional(),
  facePx: z.number().optional(),
  blur: z.number().optional(),
});
export type SelfieCheckFile = z.infer<typeof SelfieCheckFileSchema>;

export const SelfieCheckResponseSchema = z.object({
  ok: z.literal(true),
  files: z.array(SelfieCheckFileSchema),
  /** Index of the best usable pick, or null when none is usable. */
  bestIndex: z.number().nullable().default(null),
  anyUsable: z.boolean(),
});
export type SelfieCheckResponse = z.infer<typeof SelfieCheckResponseSchema>;

/** 422 from the matcher when the reference photo has no usable face. */
export const NoUsableFaceResponseSchema = z.object({
  ok: z.literal(false),
  error: z.literal('no_usable_face'),
  message: z.string(),
  /** Specifically what was wrong (too small / blurry / none found), so the UI
   *  can tell the searcher what to fix instead of "no clear face". */
  reasons: knownCodes(SelfieFaceReasonSchema).optional(),
});
export type NoUsableFaceResponse = z.infer<typeof NoUsableFaceResponseSchema>;

// ── Reference reuse (D7 / FR-10b) ────────────────────────────────────────────

/** A past reference selfie the signed-in user can reuse to search a new event. */
export const ReferenceUploadSchema = z.object({
  uploadId: z.string(),
  /** Signed, short-lived URL to display the selfie in the picker. */
  url: z.string(),
  mode: z.enum(['fused', 'person']),
  createdAt: z.string(),
  /** ISO timestamp after which the reference auto-expires (My Data / M3.4). */
  expiresAt: z.string(),
});
export type ReferenceUpload = z.infer<typeof ReferenceUploadSchema>;

/** Response for DELETE /api/findme/uploads/:uploadId (My Data delete, M3.4). */
export const DeleteReferenceResponseSchema = z.object({
  ok: z.literal(true),
  uploadId: z.string(),
});
export type DeleteReferenceResponse = z.infer<typeof DeleteReferenceResponseSchema>;

/** Response for DELETE /api/findme/me/data — full erase / consent revoke (M5.2). */
export const DeleteMyDataResponseSchema = z.object({
  ok: z.literal(true),
  deleted: z.object({
    references: z.number(),
    consents: z.number(),
    matchRuns: z.number(),
    feedback: z.number(),
  }),
});
export type DeleteMyDataResponse = z.infer<typeof DeleteMyDataResponseSchema>;

export const ListReferencesResponseSchema = z.object({
  ok: z.literal(true),
  uploads: z.array(ReferenceUploadSchema),
});
export type ListReferencesResponse = z.infer<typeof ListReferencesResponseSchema>;

/** Body for POST /api/findme/uploads/:uploadId/search — reuse a stored selfie
 *  against `eventId`. The minor/guardian + consent gating still applies per
 *  search (the gate runs again server-side). */
export const SearchByUploadRequestSchema = z.object({
  eventId: z.string().min(1),
  /** Required: who is running the search (feeds the admin alert). */
  name: SearcherNameSchema,
  mode: z.enum(['fused', 'person']).optional(),
  subjectIsMinor: z.boolean().optional(),
  guardianAttested: z.boolean().optional(),
  /** Event photo to anchor this search on (from a previous response's
   *  `anchorSuggestion`, or any result the user confirmed). */
  anchorPhotoId: z.string().min(1).optional(),
});
export type SearchByUploadRequest = z.infer<typeof SearchByUploadRequestSchema>;

// ── Admin: Find Me reference inspection + repro (admin-only, audited) ─────────

/**
 * One stored reference selfie as seen by an admin (cross-user). Unlike the
 * member-facing `ReferenceUpload`, this exposes the owner (uid/email), the
 * searcher-provided name, and the recorded `outcome` so support can find the
 * exact selfie behind a reported issue — including failed searches we now keep
 * for reproduction.
 */
export const AdminReferenceSchema = z.object({
  uploadId: z.string(),
  uid: z.string(),
  email: z.string().nullable(),
  name: z.string().nullable(),
  eventId: z.string(),
  /** Match mode that succeeded, or null for a failed/no-face search. */
  mode: z.enum(['fused', 'person']).nullable(),
  /** 'matched' or the matcher error code reproduced (e.g. 'no_usable_face'). */
  outcome: z.string(),
  subjectIsMinor: z.boolean(),
  createdAt: z.string(),
  expiresAt: z.string(),
  /** Short-lived signed URL to view/download the selfie (issuance is audited). */
  imageUrl: z.string(),
});
export type AdminReference = z.infer<typeof AdminReferenceSchema>;

export const AdminReferenceListResponseSchema = z.object({
  ok: z.literal(true),
  total: z.number(),
  references: z.array(AdminReferenceSchema),
});
export type AdminReferenceListResponse = z.infer<typeof AdminReferenceListResponseSchema>;

/** Body for POST /api/admin/findme/uploads/:uploadId/reproduce. */
export const AdminReproduceRequestSchema = z.object({
  /** Event to run against; defaults to the reference's original event. */
  eventId: z.string().min(1).optional(),
  mode: z.enum(['fused', 'face', 'person']).optional(),
});
export type AdminReproduceRequest = z.infer<typeof AdminReproduceRequestSchema>;

/**
 * Diagnostic result of an admin repro run. Mirrors the raw matcher outcome
 * (success OR the reproduced error code) and writes NOTHING to consents /
 * match_runs and does not persist a new reference — it only re-runs the stored
 * selfie so support can see what a user hit.
 */
export const AdminReproduceResponseSchema = z.object({
  ok: z.literal(true),
  uploadId: z.string(),
  eventId: z.string(),
  /** 'matched' or the matcher error code (e.g. 'no_usable_face'). */
  outcome: z.string(),
  /** Upstream HTTP status from the matcher (200 on match). */
  status: z.number(),
  message: z.string().optional(),
  mode: z.enum(['fused', 'face', 'person']).nullable(),
  modelVersion: z.string().nullable(),
  resultCount: z.number(),
  /** Top results (photoId + score + signed thumb) when matched. */
  results: z.array(
    z.object({
      photoId: z.string(),
      score: z.number(),
      thumbUrl: z.string(),
    }),
  ),
});
export type AdminReproduceResponse = z.infer<typeof AdminReproduceResponseSchema>;

// ── Event videos (GET /api/events/:id/videos) ─────────────────────────────────

/**
 * One video file of an event, as the indexer's Drive walk saw it
 * (`event_videos/<eventId>`, written by indexer/job.py). Videos get no face
 * recognition and no derivatives: playback and download go straight to Google
 * Drive by `id`, so no video byte crosses Cloud Run, Hosting or GCS egress.
 */
export const EventVideoSchema = z.object({
  /** The Drive file id. */
  id: z.string(),
  name: z.string().default(''),
  mimeType: z.string().default(''),
  clubName: z.string().default(''),
  tag: z.string().default(''),
  /** Bytes; 0 when Drive did not report a size. */
  size: z.number().nonnegative().default(0),
  /** Drive createdTime (ISO), '' when unknown. */
  addedAt: z.string().default(''),
  durationMs: z.number().int().positive().optional(),
});
export type EventVideo = z.infer<typeof EventVideoSchema>;

export const ListVideosResponseSchema = z.object({
  ok: z.literal(true),
  eventId: z.string(),
  eventName: z.string().default(''),
  videos: z.array(EventVideoSchema),
  /** Videos in Drive; above `videos.length` only when the list was capped. */
  total: z.number().int().nonnegative().default(0),
  truncated: z.boolean().default(false),
  /** When the indexer last listed them; null = never (event not re-indexed yet). */
  updatedAt: z.string().nullable().default(null),
});
export type ListVideosResponse = z.infer<typeof ListVideosResponseSchema>;
