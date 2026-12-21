/**
 * Public-build empty pre-cut clip seed (aliased over utils/masterClipsSeed.ts
 * during `npm run build:public` so personal archival clips never ship in the public bundle).
 */

export interface PreCutClip {
  id: string;
  filename?: string;
  title: string;
  quote?: string;
  space_tag?: string;
  space_title?: string;
  timestamp?: string;
  url: string;
  duration: number;
  speaker?: string;
  quote_id?: string;
  category?: string;
}

export const ANGELA_MASTER_CUTS: PreCutClip[] = [];
