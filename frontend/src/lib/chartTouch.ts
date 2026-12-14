/**
 * The ONE touch contract for the phone's chart surface.
 *
 * WHY A SHARED CONSTANT
 * ---------------------
 * `touch-action` is resolved on the element the finger lands on, and there are FOUR such
 * elements on the mobile chart: the canvas host, each lower indicator pane (its own
 * Lightweight Charts instance, so its own canvas), and the drawing overlay that sits above
 * the candles. If any one of them disagrees, a swipe that starts there behaves differently
 * from the rest — which is exactly the class of bug reported ("vertical scrolling does not
 * work over the chart"). So the value is defined once and used everywhere.
 *
 * WHY `pan-y pinch-zoom` AND NOT PLAIN `pan-y`
 * --------------------------------------------
 * `pan-y` alone would break zoom. Lightweight Charts does not use native pinch-zoom: its
 * pinch handler is its own non-passive `touchmove` listener that calls `preventDefault()` and
 * scales the time range by the finger distance. Under `pan-y` a two-finger gesture is treated
 * as a (disallowed) browser pinch, the gesture is consumed at the compositor, and that
 * listener never delivers — so the chart would silently stop zooming.
 *
 * `pinch-zoom` keeps two-finger gestures deliverable and cancelable, so the library's handler
 * runs and wins, while `pan-y` still reserves the VERTICAL single-finger axis for the page.
 *
 * WHY NOT `manipulation` OR `pan-x pan-y pinch-zoom`
 * -------------------------------------------------
 * `manipulation` is an alias for `pan-x pan-y pinch-zoom`: it would also give horizontal page
 * scrolling back, which is not wanted and would fight the chart's own history panning.
 * Reserving `pan-x` for the chart is what keeps the time axis navigable.
 *
 * WHERE IT IS NOT APPLIED
 * -----------------------
 * Not on the desktop (`mobileTouchScroll` is false there, so the property is left `auto`,
 * the platform default), and not while a drawing tool is armed — an armed tool declares
 * `none`, because every gesture is then an anchor and the page must not scroll mid-stroke.
 */
export const MOBILE_CHART_TOUCH_ACTION = "pan-y pinch-zoom";
