/** A change was about to leave, and may not now. It has not been sent, and has not failed. */
export class ChangeHeldError extends Error {}

let mayNotSend = () => false;

/** Has `refuseHeld` throw for as long as this is true. */
export function holdChangesWhile(isHeld: () => boolean) {
  mayNotSend = isHeld;
}

/** For right before a change leaves: the compatibility check before that can take ten seconds. */
export function refuseHeld() {
  if (mayNotSend()) throw new ChangeHeldError();
}
