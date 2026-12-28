import { sharedIcons } from '../adminIcons';
const I = {
  ...sharedIcons,
  overview: <><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></>,
  users: <><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.6-3.6 3.2-5.5 6.5-5.5s5.9 1.9 6.5 5.5"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.8c2 .7 3.2 2.4 3.5 5.2"/></>,
  home: <><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9v11h14V9"/><path d="M10 20v-6h4v6"/></>,
  log: <><path d="M7 3h10l3 3v15H4V3h3z"/><path d="M8 9h8M8 13h8M8 17h5"/></>,
  back: <><path d="M15 18 9 12l6-6"/></>,
  x: <><path d="M6 6l12 12M18 6 6 18"/></>,
  search: <><circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/></>,
  menu: <><path d="M4 7h16M4 12h16M4 17h16"/></>,
  prev: <><path d="m15 6-6 6 6 6"/></>,
  refresh: <><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></>,
  check: <><circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/></>,
  info: <><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/></>,
  table: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M9 4v16"/></>,
  chart: <><path d="M3 17l5-5 4 3 8-8"/><path d="M3 21h18"/></>,
};
export const icon = (name: keyof typeof I) => <svg className="admin-icon" viewBox="0 0 24 24" aria-hidden="true">{I[name]}</svg>;
