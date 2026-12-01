/**
 * "Powered by InsightFace" — the credit InsightFace asked for in return for
 * waiving the buffalo_l licence fee for our nonprofit photo search
 * (2026-12-01 → 2027-11-30, covering every club on the platform; reviewed
 * together on 2027-12-01). Find-Me's face detection (SCRFD det_10g) and face
 * matching (ArcFace w600k_r50) both come from that model pack.
 *
 * The wording is theirs: a plain "Powered by InsightFace" linking to
 * insightface.ai, no heading or description. It is a brand name, so it is not
 * translated. Keep it on the photo-search page and in the app-wide footer for
 * as long as buffalo_l runs in production — removing it breaks the terms of the
 * waiver. With our warm thanks to InsightFace for supporting volunteer-run
 * running clubs.
 */
export const INSIGHTFACE_URL = 'https://www.insightface.ai/';

export function InsightFaceCredit({ className }: { className?: string }): JSX.Element {
  return (
    <a
      className={className ? `insightface-credit ${className}` : 'insightface-credit'}
      href={INSIGHTFACE_URL}
      target="_blank"
      rel="noopener noreferrer"
    >
      Powered by InsightFace
    </a>
  );
}
