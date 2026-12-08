/**
 * Is this a phone? A small screen that is touched rather than pointed at.
 *
 * Not the user agent: a touch laptop has a fine pointer and hover, a tablet
 * has a big screen, and both are better treated as the laptop this app was
 * built for. A phone's speaker sits next to its microphone and its memory is
 * short, which is what the phone defaults are about.
 */
export const isPhone: boolean =
  typeof matchMedia === 'function'
  && matchMedia('(pointer: coarse) and (hover: none)').matches
  && Math.min(screen.width, screen.height) < 600;

/** Touched rather than pointed at: no keyboard to speak of, so no key hints. */
export const isTouch: boolean =
  typeof matchMedia === 'function' && matchMedia('(hover: none)').matches;
