// PORTH-791 — is this page load someone coming back from signing in?
//
// Sign-in returns to the address the person was on, which may be a page of whoever used the tab
// before them. The guard needs to tell that apart from someone already signed in who opens a page
// their role can't: the first goes to their own home, the second is told "Access denied".
//
// The address itself carries nothing, so the tab remembers: marked on the way out, read once on the
// way back, before anything renders. sessionStorage belongs to one tab and survives the trip through
// the identity provider. Without it (blocked storage) nothing is remembered, and the page says
// "Access denied" with a way home.
import { useLocation } from 'react-router-dom'

const KEY = 'ems.signing-in'

let returned = false

/** Call just before leaving for Porth's sign-in. */
export function markSigningIn(): void {
  try {
    window.sessionStorage.setItem(KEY, '1')
  } catch {
    /* no storage: see above */
  }
}

/** Read the mark once, at start-up, and clear it so it counts for this page load only. */
export function captureSignInReturn(): void {
  try {
    returned = window.sessionStorage.getItem(KEY) !== null
    window.sessionStorage.removeItem(KEY)
  } catch {
    returned = false
  }
}

/** Is this the address sign-in returned them to? False as soon as they go anywhere else:
 *  React Router gives only the address a page load started on the key 'default'. */
export function useIsSignInReturn(): boolean {
  return useLocation().key === 'default' && returned
}
