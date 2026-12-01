// The app's own events (config applied or rejected, logins, UniFi errors),
// kept in memory for the Logs page and printed to stdout for
// `docker compose logs app`. In memory only: they start fresh on restart.

export class EventLog {
  constructor({ max = 300, print = true } = {}) {
    this.max = max;
    this.print = print;
    this.events = [];
  }

  /**
   * @param {'ok'|'info'|'warn'|'error'} level
   * @param {string} title  one line, shown in the UI
   * @param {string} [hint] more detail
   */
  add(level, title, hint = null) {
    const event = { time: new Date().toISOString(), source: 'app', kind: 'app', level, title, hint };
    this.events.push(event);
    if (this.events.length > this.max) this.events.shift();
    if (this.print) {
      const line = `${event.time} [${level}] ${title}${hint ? ` | ${hint.replace(/\s*\n\s*/g, ' / ')}` : ''}`;
      (level === 'error' ? console.error : console.log)(line);
    }
    return event;
  }

  /** Newest first. */
  list() {
    return [...this.events].reverse();
  }
}
