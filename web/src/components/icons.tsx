import type { ReactElement, SVGProps } from "react";

const base: SVGProps<SVGSVGElement> = {
  width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor",
  strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true,
};

const filled: SVGProps<SVGSVGElement> = { ...base, fill: "currentColor", stroke: "none" };

export const PlayIcon = () => <svg {...filled}><path d="M4.5 2.8v10.4a.6.6 0 0 0 .92.5l8-5.2a.6.6 0 0 0 0-1l-8-5.2a.6.6 0 0 0-.92.5Z" /></svg>;
export const PauseIcon = () => <svg {...filled}><rect x="3.5" y="2.5" width="3.2" height="11" rx="1" /><rect x="9.3" y="2.5" width="3.2" height="11" rx="1" /></svg>;
export const FramePrevIcon = () => <svg {...base}><path d="M10 3 5 8l5 5" /></svg>;
export const FrameNextIcon = () => <svg {...base}><path d="m6 3 5 5-5 5" /></svg>;
export const BackIcon = () => <svg {...base}><path d="M7 3 2.5 8 7 13M13.5 3 9 8l4.5 5" /></svg>;
export const ForwardIcon = () => <svg {...base}><path d="m9 3 4.5 5L9 13M2.5 3 7 8l-4.5 5" /></svg>;
export const VolumeIcon = () => <svg {...base}><path d="M2.5 6.2h2.4L8 3.5v9L4.9 9.8H2.5z" /><path d="M10.6 5.6a3.4 3.4 0 0 1 0 4.8M12.3 3.8a6 6 0 0 1 0 8.4" /></svg>;
export const MuteIcon = () => <svg {...base}><path d="M2.5 6.2h2.4L8 3.5v9L4.9 9.8H2.5z" /><path d="m10.5 6 3.5 4M14 6l-3.5 4" /></svg>;
export const RegionIcon = () => <svg {...base}><path d="M2.5 5V3.5a1 1 0 0 1 1-1H5M11 2.5h1.5a1 1 0 0 1 1 1V5M13.5 11v1.5a1 1 0 0 1-1 1H11M5 13.5H3.5a1 1 0 0 1-1-1V11" /><path d="M6.5 6.5h3v3h-3z" /></svg>;
export const CommentIcon = () => <svg {...base}><path d="M2.5 3.8a1.3 1.3 0 0 1 1.3-1.3h8.4a1.3 1.3 0 0 1 1.3 1.3v6.2a1.3 1.3 0 0 1-1.3 1.3H7L4.2 13.7v-2.4h-.4a1.3 1.3 0 0 1-1.3-1.3z" /></svg>;
export const HelpIcon = () => <svg {...base}><circle cx="8" cy="8" r="6" /><path d="M6.3 6.2a1.8 1.8 0 1 1 2.5 1.7c-.5.3-.8.6-.8 1.2M8 11.3v.1" /></svg>;
export const CheckIcon = () => <svg {...base}><path d="m3.5 8.5 3 3 6-7" /></svg>;
export const ChevronIcon = () => <svg {...base}><path d="m4 6 4 4 4-4" /></svg>;
export const SendIcon = () => <svg {...base}><path d="M13.5 2.5 2.5 7l4 1.8L8.3 13zM6.5 8.8l7-6.3" /></svg>;
export const LockIcon = () => <svg {...base}><rect x="3.5" y="7" width="9" height="6.5" rx="1.3" /><path d="M5.5 7V5.3a2.5 2.5 0 0 1 5 0V7" /></svg>;
export const EditIcon = () => <svg {...base}><path d="m10.5 3 2.5 2.5L6 12.5l-3 .5.5-3z" /></svg>;
export const TrashIcon = () => <svg {...base}><path d="M3 4.5h10M6.2 4.5V3h3.6v1.5M4.5 4.5l.6 8.2a1 1 0 0 0 1 .8h3.8a1 1 0 0 0 1-.8l.6-8.2" /></svg>;
export const MoreIcon = () => <svg {...filled}><circle cx="3.5" cy="8" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="12.5" cy="8" r="1.4" /></svg>;
export const FullscreenIcon = () => <svg {...base}><path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" /></svg>;
export const ExitFullscreenIcon = () => <svg {...base}><path d="M6 2.5V6H2.5M13.5 6H10V2.5M10 13.5V10h3.5M2.5 10H6v3.5" /></svg>;
export const CloseIcon = () => <svg {...base}><path d="m3.5 3.5 9 9M12.5 3.5l-9 9" /></svg>;
export const HomeIcon = () => <svg {...base}><path d="M2.5 7.5 8 3l5.5 4.5M4 6.8v6a.7.7 0 0 0 .7.7h6.6a.7.7 0 0 0 .7-.7v-6" /></svg>;
export const DashboardIcon = () => <svg {...base}><path d="M2.5 2.5h4.6v6H2.5zM8.9 2.5h4.6v3.4H8.9zM2.5 10.3h4.6v3.2H2.5zM8.9 7.7h4.6v5.8H8.9z" /></svg>;
export const ReviewNavIcon = () => <svg {...base}><rect x="2" y="3" width="12" height="8.5" rx="1.5" /><path d="M6.8 5.6v3.3L9.6 7.2zM5 14h6" /></svg>;
export const PublishNavIcon = () => <svg {...base}><rect x="2.5" y="2.5" width="11" height="11" rx="1.6" /><path d="m3 11 3.2-3.2 2.6 2.6 1.8-1.8L13 11.6M10.5 5.6v.1" /></svg>;
export const RequestsNavIcon = () => <svg {...base}><path d="M3 3.5h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7.5L4.5 14v-2.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z" /><path d="m5.6 7.6 1.6 1.5 3.2-3.2" /></svg>;
export const FolderIcon = () => <svg {...base}><path d="M2 4.6a1 1 0 0 1 1-1h3l1.4 1.6H13a1 1 0 0 1 1 1V11.6a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z" /></svg>;
export const BackToIcon = () => <svg {...base}><path d="M10 3 5 8l5 5" /></svg>;

/** One glyph per animation kind (BL-079); unknown kinds use "other". Drawn on a 12x12 grid. */
const A = { width: 12, height: 12, viewBox: "0 0 12 12", fill: "none", stroke: "currentColor", strokeWidth: 1.3, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as SVGProps<SVGSVGElement>;
const ANIM_GLYPHS: Record<string, ReactElement> = {
  card: <><rect x="1.5" y="2.5" width="9" height="7" rx="1.3" /></>,
  lower_third: <><rect x="1.5" y="2" width="9" height="8" rx="1" /><path d="M3 8h4" /></>,
  title: <path d="M2.5 3h7M6 3v6.5" />,
  chapter: <path d="M3 1.8v8.4M3 2.2h6l-1.4 2L9 6.2H3" />,
  zoom: <><circle cx="5.2" cy="5.2" r="3" /><path d="m7.5 7.5 2.5 2.5M5.2 4v2.4M4 5.2h2.4" /></>,
  punch: <path d="M1.8 4.2V1.8h2.4M7.8 1.8h2.4v2.4M10.2 7.8v2.4H7.8M4.2 10.2H1.8V7.8" />,
  broll: <><rect x="1.5" y="2.5" width="9" height="7" rx="1.3" /><path d="m5 4.6 2.4 1.4L5 7.4z" /></>,
  caption: <><rect x="1.5" y="2.5" width="9" height="7" rx="1.3" /><path d="M3.4 5.6h2M6.8 5.6h1.8M3.4 7.4h3.4" /></>,
  end_card: <><rect x="1.5" y="2.5" width="9" height="7" rx="1.3" /><path d="M8.5 4v4" /></>,
  sfx: <path d="M1.8 4.6h1.8L6 2.6v6.8L3.6 7.4H1.8zM8 4.4a2.2 2.2 0 0 1 0 3.2" />,
  other: <path d="M6 1.6 7.3 4.7l3.2.3-2.4 2.1.8 3.2L6 8.7 3.1 10.3l.8-3.2L1.5 5l3.2-.3z" />,
};
export const AnimKindIcon = ({ kind }: { kind: string }) => <svg {...A}>{ANIM_GLYPHS[kind] ?? ANIM_GLYPHS.other}</svg>;

export const SearchIcon = () => <svg {...base}><circle cx="7" cy="7" r="4.2" /><path d="m10.2 10.2 3.3 3.3" /></svg>;
