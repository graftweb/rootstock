import type { ScheduledEvent } from "./bindings.js";

/*
 * Platform events on the wire. The platform POSTs them, as JSON, to the app worker's reserved
 * path EVENTS_PATH + "scheduled" or + "queue"; the Worker SDK maps them to the scheduled() and
 * queue() handlers.
 *
 *   scheduled: request body ScheduledEvent. Any 2xx response is success; anything else (or no
 *              response) is a failure, retried a few times before the next occurrence.
 *   queue:     request body QueueEvent. A 2xx response may carry QueueEventResult as JSON;
 *              messages it does not list are acknowledged. Any other response retries every
 *              message, except those the JSON body still lists in ack.
 */

export interface QueueEventMessage {
  id: string;
  /** The value the sender passed, after a JSON round trip. */
  body: unknown;
  /** Deliveries so far, this one included (1 on the first delivery). */
  attempts: number;
  /** When the message was sent, epoch milliseconds. */
  timestamp: number;
}

export interface QueueEvent {
  /** The binding name of the queue in rootstock.json. */
  queue: string;
  messages: QueueEventMessage[];
}

export interface QueueEventResult {
  ack?: string[];
  retry?: { id: string; delaySeconds?: number }[];
}

export type PlatformEvent = { type: "scheduled"; event: ScheduledEvent } | { type: "queue"; event: QueueEvent };

/** What the platform made of a delivery. status 0: the app could not be reached or did not answer in time. */
export interface PlatformEventOutcome {
  status: number;
  /** The parsed JSON body of a queue delivery's response, when it had one. */
  result?: QueueEventResult;
  error?: string;
}
