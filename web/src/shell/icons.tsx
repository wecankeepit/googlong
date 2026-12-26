/**
 * The shell's few icons, drawn here rather than imported: four chevrons, a sun, a moon and a cross
 * are not worth a dependency. Stroked in `currentColor`, so each takes the theme of its button.
 */
const svg = (size: number, children: React.ReactNode) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {children}
  </svg>
);

export const ChevronLeft = ({ size }: { size: number }) => svg(size, <polyline points="15 6 9 12 15 18" />);
export const ChevronRight = ({ size }: { size: number }) => svg(size, <polyline points="9 6 15 12 9 18" />);
export const ChevronUp = ({ size }: { size: number }) => svg(size, <polyline points="6 15 12 9 18 15" />);
export const ChevronDown = ({ size }: { size: number }) => svg(size, <polyline points="6 9 12 15 18 9" />);
export const Cross = ({ size }: { size: number }) =>
  svg(size, <><line x1="6" y1="6" x2="18" y2="18" /><line x1="18" y1="6" x2="6" y2="18" /></>);
export const Moon = ({ size }: { size: number }) => svg(size, <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />);
export const Sun = ({ size }: { size: number }) =>
  svg(
    size,
    <>
      <circle cx="12" cy="12" r="4" />
      <line x1="12" y1="2" x2="12" y2="4" /><line x1="12" y1="20" x2="12" y2="22" />
      <line x1="2" y1="12" x2="4" y2="12" /><line x1="20" y1="12" x2="22" y2="12" />
      <line x1="4.9" y1="4.9" x2="6.3" y2="6.3" /><line x1="17.7" y1="17.7" x2="19.1" y2="19.1" />
      <line x1="4.9" y1="19.1" x2="6.3" y2="17.7" /><line x1="17.7" y1="6.3" x2="19.1" y2="4.9" />
    </>
  );
