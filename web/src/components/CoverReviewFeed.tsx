/**
 * Feed preview of an image-set review (EP-004 §4, BL-059): the chosen (or picked) cover inside a neutral phone profile
 * grid, and every variant at its real feed size with the grid crop and the zones the platform UI covers. No platform
 * brand, logo or real account: grey placeholders and generic labels only.
 */
import { useState } from "react";
import type { AssetVariantView } from "@core/api";
import { PROFILE_WIDTH, boxStyle, feedSize, gridCrop, gridTileRatio, safeZones, tileWidth, type ImageArtifactId } from "../lib/feedPreview";
import { ARTIFACT_LABEL } from "../lib/coverReview";
import { useBoxSize } from "./CoverReviewParts";

interface FeedProps {
  artifact: ImageArtifactId;
  variants: AssetVariantView[];
  chosen: string | null;
}

const PLACEHOLDER_TILES = 8;

export function CoverReviewFeed({ artifact, variants, chosen }: FeedProps) {
  const usable = variants.filter((v) => !v.missing);
  const [pick, setPick] = useState<string | null>(null);
  const [zones, setZones] = useState(true);
  const [ref, size] = useBoxSize<HTMLDivElement>();
  const current = usable.find((v) => v.id === pick) ?? usable.find((v) => v.id === chosen) ?? usable[0] ?? null;
  const gridW = Math.max(240, Math.min(PROFILE_WIDTH, (size.w || PROFILE_WIDTH) - 32));
  const thumb = artifact === "thumb-16x9";

  return (
    <div className="cr-feed" ref={ref} data-feed-preview>
      <div className="cr-feed-bar">
        <span className="muted">Preview with</span>
        <div className="seg" role="group" aria-label="Variant in the preview">
          {usable.map((v) => (
            <button key={v.id} type="button" className={current?.id === v.id ? "on" : ""} aria-pressed={current?.id === v.id} onClick={() => setPick(v.id)}>
              {v.id === chosen ? "★ " : ""}{v.id.toUpperCase()}
            </button>
          ))}
        </div>
        <label className="cr-zones-toggle"><input type="checkbox" checked={zones} onChange={(e) => setZones(e.target.checked)} /> Safe zones</label>
      </div>
      {!current ? (
        <p className="muted cr-feed-empty">No variant file to preview.</p>
      ) : thumb ? (
        <ThumbList variants={usable} current={current.id} chosen={chosen} zones={zones} />
      ) : (
        <div className="cr-feed-cols">
          <section className="cr-feed-col" aria-label="Profile grid">
            <h3 className="cr-feed-h">Profile grid <span className="muted">· crops to {artifact === "cover-4x5" ? "1:1" : "3:4"}</span></h3>
            <ProfileMock artifact={artifact} v={current} width={gridW} />
          </section>
          <section className="cr-feed-col" aria-label="Each variant at feed size">
            <h3 className="cr-feed-h">At feed size <span className="muted">· 1/3 of a {Math.round(gridW)} px grid</span></h3>
            <div className="cr-feed-tiles">
              {usable.map((v) => <FeedTile key={v.id} artifact={artifact} v={v} gridW={gridW} chosen={v.id === chosen} zones={zones} />)}
            </div>
            {zones && <p className="muted small cr-feed-note">Shaded: what the {artifact === "cover-4x5" ? "1:1 grid cuts" : "player covers (top bar, buttons, caption)"}; dashed: the {artifact === "cover-4x5" ? "1:1" : "3:4"} grid crop.</p>}
          </section>
        </div>
      )}
    </div>
  );
}

/** A neutral phone profile: avatar, name bars, counters, and a 3-column grid with the cover in the first tile. */
function ProfileMock({ artifact, v, width }: { artifact: ImageArtifactId; v: AssetVariantView; width: number }) {
  const tile = tileWidth(width);
  const ratio = gridTileRatio(artifact) ?? 1;
  return (
    <div className="cr-phone-mock" style={{ width }} data-profile-mock>
      <div className="cr-pm-head">
        <span className="cr-pm-avatar" aria-hidden />
        <div className="cr-pm-stats" aria-hidden>
          {["posts", "followers", "following"].map((k) => <span key={k}><b>—</b><small>{k}</small></span>)}
        </div>
      </div>
      <div className="cr-pm-name" aria-hidden><span /><span /></div>
      <div className="cr-pm-tabs" aria-hidden><span className="on" /><span /><span /></div>
      <div className="cr-pm-grid" style={{ gridTemplateColumns: `repeat(3, ${tile}px)` }}>
        <div className="cr-pm-tile cover" style={{ width: tile, height: tile / ratio }} data-profile-tile={v.id}>
          <img src={v.url} alt={`Variant ${v.id.toUpperCase()} in the profile grid`} draggable={false} />
          <span className="cr-pm-views" aria-hidden>▷ —</span>
        </div>
        {Array.from({ length: PLACEHOLDER_TILES }, (_, i) => (
          <div key={i} className={`cr-pm-tile ph ph${i % 4}`} style={{ width: tile, height: tile / ratio }} aria-hidden />
        ))}
      </div>
      <p className="muted small cr-pm-label">{ARTIFACT_LABEL[artifact]} · variant {v.id.toUpperCase()}</p>
    </div>
  );
}

/** One variant at its feed size, with the grid crop (dashed) and the covered zones (shaded). */
function FeedTile({ artifact, v, gridW, chosen, zones }: { artifact: ImageArtifactId; v: AssetVariantView; gridW: number; chosen: boolean; zones: boolean }) {
  const s = feedSize(artifact, gridW);
  const crop = gridCrop(artifact);
  return (
    <figure className={`cr-feed-tile${chosen ? " chosen" : ""}`} data-feed-tile={v.id}>
      <div className="cr-ft-media" style={{ width: s.width, height: s.height }}>
        <img src={v.url} alt={`Variant ${v.id.toUpperCase()} at feed size`} draggable={false} />
        {zones && safeZones(artifact).map((z) => (
          <span key={z.id} className="cr-zone" style={boxStyle(z)} title={z.label} data-zone={z.id} />
        ))}
        {zones && crop && <span className="cr-crop" style={boxStyle(crop)} aria-hidden />}
      </div>
      <figcaption>{chosen ? "★ " : ""}{v.id.toUpperCase()} <span className="muted">{Math.round(s.width)}×{Math.round(s.height)}</span></figcaption>
    </figure>
  );
}

/** Thumbnails as a video list shows them: 320 px wide, a duration badge, title and channel placeholders. */
function ThumbList({ variants, current, chosen, zones }: { variants: AssetVariantView[]; current: string; chosen: string | null; zones: boolean }) {
  const s = feedSize("thumb-16x9");
  const ordered = [...variants].sort((a, b) => (a.id === current ? -1 : b.id === current ? 1 : 0));
  return (
    <div className="cr-thumb-list" data-thumb-list>
      {ordered.map((v) => (
        <article key={v.id} className={`cr-thumb-card${v.id === current ? " current" : ""}`} data-feed-tile={v.id}>
          <div className="cr-ft-media" style={{ width: s.width, height: s.height }}>
            <img src={v.url} alt={`Variant ${v.id.toUpperCase()} as a list thumbnail`} draggable={false} />
            <span className="cr-duration" aria-hidden>12:34</span>
            {zones && safeZones("thumb-16x9").map((z) => <span key={z.id} className="cr-zone" style={boxStyle(z)} title={z.label} data-zone={z.id} />)}
          </div>
          <div className="cr-thumb-meta" aria-hidden>
            <span className="cr-pm-avatar small" />
            <div><span className="bar w90" /><span className="bar w60" /><span className="bar w40 dim" /></div>
          </div>
          <p className="small">{v.id === chosen ? "★ " : ""}Variant {v.id.toUpperCase()} <span className="muted">· 320×180</span></p>
        </article>
      ))}
    </div>
  );
}
