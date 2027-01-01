import axios, { type AxiosAdapter } from 'axios'

// Every call from this page, to whichever API, sent a few at a time.
//
// A page that reads each group or each person sends one call for each, all at once. An AWS
// account runs only so many Lambda functions at a time (a new one may run 10), and each call
// needs one for its sign-in check and then one for its answer. A call over that limit is
// refused by the API gateway before Porth sees it, without the headers the browser needs to
// show why, so the page could only say "Network Error" (PORTH-789).

/** The most calls waiting for an answer at once. */
const AT_ONCE = 4

let running = 0
const waiting: (() => void)[] = []

export const inTurn: AxiosAdapter = async (config) => {
  if (running < AT_ONCE) running += 1
  else await new Promise<void>(start => { waiting.push(start) })
  try {
    return await axios.getAdapter(axios.defaults.adapter)(config)
  } finally {
    // Hand the place to the next in line, or give it up.
    const next = waiting.shift()
    if (next) next()
    else running -= 1
  }
}
