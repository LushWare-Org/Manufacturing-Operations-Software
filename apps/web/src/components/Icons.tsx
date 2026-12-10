/** Stroke icons for the shell and tiles: 24×24 grid, current colour, 1.75 stroke. */
import type { ReactNode, SVGProps } from 'react';

export type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function make(paths: ReactNode) {
  return function Icon({ size = 18, ...props }: IconProps) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        {...props}
      >
        {paths}
      </svg>
    );
  };
}

export const IconFactory = make(
  <>
    <path d="M3 21V10l6 4V10l6 4V6l6-3v18H3Z" />
    <path d="M7 17h2M12 17h2M17 17h1" />
  </>,
);
export const IconLayers = make(
  <>
    <path d="m12 3 9 5-9 5-9-5 9-5Z" />
    <path d="m3 13 9 5 9-5" />
  </>,
);
export const IconCpu = make(
  <>
    <rect x="6" y="6" width="12" height="12" rx="2" />
    <rect x="9.5" y="9.5" width="5" height="5" rx="1" />
    <path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3" />
  </>,
);
export const IconUsers = make(
  <>
    <circle cx="9" cy="8" r="3.5" />
    <path d="M2.5 20c.6-3.4 3.3-5.5 6.5-5.5s5.9 2.1 6.5 5.5" />
    <path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.7c1.9.7 3.2 2.5 3.5 5.3" />
  </>,
);
export const IconBox = make(
  <>
    <path d="m12 2.8 8.5 4.6v9.2L12 21.2l-8.5-4.6V7.4L12 2.8Z" />
    <path d="m3.8 7.6 8.2 4.5 8.2-4.5M12 12.1v9" />
  </>,
);
export const IconWrench = make(
  <path d="M14.7 6.3a4 4 0 0 0 5 5L21 12.6a6 6 0 0 1-7.6 1.8l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9A6 6 0 0 1 12.2 3.8l1.3 1.3-1 1 1.2 1.2 1-1Z" />,
);
export const IconShield = make(
  <>
    <path d="M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6L12 3Z" />
    <path d="m8.8 12 2.2 2.2 4.4-4.4" />
  </>,
);
export const IconCart = make(
  <>
    <circle cx="9" cy="20" r="1.3" />
    <circle cx="18" cy="20" r="1.3" />
    <path d="M2.5 3.5h2.6l2.4 11.2a1.5 1.5 0 0 0 1.5 1.2h8.6a1.5 1.5 0 0 0 1.4-1.1L21 8H6" />
  </>,
);
export const IconCalendar = make(
  <>
    <rect x="3.5" y="5" width="17" height="15.5" rx="2.5" />
    <path d="M3.5 10h17M8 3v4M16 3v4" />
  </>,
);
export const IconFlow = make(
  <>
    <rect x="3" y="3.5" width="7" height="6" rx="1.5" />
    <rect x="14" y="14.5" width="7" height="6" rx="1.5" />
    <path d="M6.5 9.5v3a2 2 0 0 0 2 2H14M17.5 14.5V11" />
    <circle cx="17.5" cy="7" r="3" />
  </>,
);
export const IconChart = make(
  <>
    <path d="M3.5 3.5v17h17" />
    <path d="m7.5 15 4-4.5 3 3 5.5-6.5" />
  </>,
);
export const IconBuilding = make(
  <>
    <path d="M4 21V5a1.5 1.5 0 0 1 1.5-1.5h8A1.5 1.5 0 0 1 15 5v16M15 9h4.5A1.5 1.5 0 0 1 21 10.5V21M2.5 21h19" />
    <path d="M8 8h3M8 12h3M8 16h3" />
  </>,
);
export const IconBell = make(
  <>
    <path d="M6 9.5a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15.5 6 9.5Z" />
    <path d="M10.2 20.5a2 2 0 0 0 3.6 0" />
  </>,
);
export const IconSun = make(
  <>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" />
  </>,
);
export const IconMoon = make(<path d="M20.5 14.5A8.5 8.5 0 1 1 9.5 3.5a7 7 0 0 0 11 11Z" />);
export const IconRefresh = make(
  <>
    <path d="M20.5 12a8.5 8.5 0 0 1-15 5.5M3.5 12a8.5 8.5 0 0 1 15-5.5" />
    <path d="M18.5 2.5v4h-4M5.5 21.5v-4h4" />
  </>,
);
export const IconSearch = make(
  <>
    <circle cx="11" cy="11" r="6.5" />
    <path d="m20.5 20.5-4.8-4.8" />
  </>,
);
export const IconChevronRight = make(<path d="m9 5 7 7-7 7" />);
export const IconChevronDown = make(<path d="m5 9 7 7 7-7" />);
export const IconUser = make(
  <>
    <circle cx="12" cy="8" r="4" />
    <path d="M4 21c.8-4 4-6.5 8-6.5s7.2 2.5 8 6.5" />
  </>,
);
export const IconLogout = make(
  <>
    <path d="M14.5 4.5h3A1.5 1.5 0 0 1 19 6v12a1.5 1.5 0 0 1-1.5 1.5h-3" />
    <path d="M10 16.5 5.5 12 10 7.5M5.5 12H15" />
  </>,
);
export const IconSwitch = make(
  <>
    <path d="M4 8h14l-3.5-3.5M20 16H6l3.5 3.5" />
  </>,
);
export const IconLogo = make(
  <>
    <path d="M12 2.8 20 7.4v9.2l-8 4.6-8-4.6V7.4l8-4.6Z" strokeWidth={2} />
    <path d="M8.5 15V9.5l3.5 3 3.5-3V15" strokeWidth={2} />
  </>,
);
export const IconTrend = make(
  <>
    <path d="m3 17 6-6 4 4 8-8" />
    <path d="M15 7h6v6" />
  </>,
);
export const IconAlert = make(
  <>
    <path d="M10.3 4.2 2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0Z" />
    <path d="M12 9.5v4M12 17h.01" />
  </>,
);
export const IconClock = make(
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </>,
);
export const IconCheck = make(
  <>
    <circle cx="12" cy="12" r="8.5" />
    <path d="m8.5 12 2.5 2.5 4.5-5" />
  </>,
);
export const IconGauge = make(
  <>
    <path d="M4.2 17.5A8.5 8.5 0 1 1 19.8 17.5" />
    <path d="m12 13 4-4.5" />
    <circle cx="12" cy="13" r="1.2" />
  </>,
);
