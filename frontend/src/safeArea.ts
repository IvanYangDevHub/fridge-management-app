/**
 * The left and right safe-area insets in px (an installed iOS app in landscape keeps content clear of the Dynamic
 * Island and rounded corners with them). The browser resolves the `--sal`/`--sar` variables from styles.css on a
 * hidden probe; anywhere without safe areas, or without env() support, both are 0.
 */
export function horizontalSafeArea(): { left: number; right: number } {
  const probe = document.createElement('div');
  probe.style.cssText = 'position: fixed; visibility: hidden; pointer-events: none; padding-left: var(--sal); padding-right: var(--sar);';
  document.body.append(probe);
  const style = window.getComputedStyle(probe);
  const inset = (value: string) => parseFloat(value) || 0;
  const result = { left: inset(style.paddingLeft), right: inset(style.paddingRight) };
  probe.remove();
  return result;
}
