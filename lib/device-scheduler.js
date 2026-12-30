'use strict';

/**
 * Per-device polling loops adapted from Tapo Hub beta.3.
 *
 * A slow device must not hold up the next device: every device owns one timer,
 * one in-flight poll and its own failure counter. The caller supplies the
 * device-specific cadence and retry policy so energy accounting can remain
 * outside this scheduler.
 */
class DeviceScheduler {
  constructor({ poll, intervalFor, retryFor, onError = () => {}, isStopped = () => false }) {
    if (typeof poll !== 'function') throw new TypeError('poll callback is required');
    this.pollDevice = poll;
    this.intervalFor = typeof intervalFor === 'function' ? intervalFor : () => 3000;
    this.retryFor = typeof retryFor === 'function' ? retryFor : () => 6000;
    this.onError = onError;
    this.isStopped = isStopped;
    this.timers = new Map();
    this.running = new Set();
    this.failures = new Map();
    this.cancelled = new Set();
    this.stopped = false;
  }

  schedule(device, delay = 0) {
    const id = device?.id;
    if (!id || this.stopped || this.isStopped() || device.retired) return;
    clearTimeout(this.timers.get(id));
    this.cancelled.delete(id);
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.run(device);
    }, Math.max(0, Number(delay) || 0));
    this.timers.set(id, timer);
  }

  async run(device) {
    const id = device?.id;
    if (!id || this.stopped || this.isStopped() || this.cancelled.has(id) || device.retired || this.running.has(id)) return;
    this.running.add(id);
    let ok = false;
    try {
      const result = await this.pollDevice(device);
      ok = result !== false;
      if (ok) this.failures.set(id, 0);
      else {
        const count = (this.failures.get(id) || 0) + 1;
        this.failures.set(id, count);
        try {
          const message = device.lastError || device.lastChildrenError || 'device poll failed';
          this.onError(new Error(message), device, count);
        } catch {}
      }
    } catch (error) {
      const count = (this.failures.get(id) || 0) + 1;
      this.failures.set(id, count);
      try { this.onError(error, device, count); } catch {}
    } finally {
      this.running.delete(id);
      if (!this.stopped && !this.isStopped() && !this.cancelled.has(id) && !device.retired) {
        const failures = this.failures.get(id) || 0;
        const delay = ok ? this.intervalFor(device) : this.retryFor(device, failures);
        this.schedule(device, delay);
      }
    }
  }

  cancel(deviceOrId) {
    const id = typeof deviceOrId === 'string' ? deviceOrId : deviceOrId?.id;
    if (!id) return;
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.cancelled.add(id);
    this.failures.delete(id);
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

module.exports = { DeviceScheduler };
