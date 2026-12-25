// Runs consecutive Drift delay stages off the page thread. One job per worker; the caller terminates it. MIT.
import { runDriftDelayStage } from './drift-delay.js';

self.onmessage = async ({ data: { channels, rate, stages } }) => {
  try {
    for (const [index, params] of stages.entries()) {
      // A browser ends a terminated worker when its current task returns, so give it that chance before every stage.
      await new Promise(resolve => setTimeout(resolve, 0));
      runDriftDelayStage(channels, rate, params);
      self.postMessage({ stage: index });
    }
    self.postMessage({ channels }, channels.map(channel => channel.buffer));
  } catch (error) {
    self.postMessage({ error: String(error?.message ?? error) });
  }
};
