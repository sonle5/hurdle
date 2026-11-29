import { defineSuite } from "hurdle";

// Stage-1.5 dry run of the supercompiler loop against a stub engine controller:
// deterministic, offline and free. Every Task runs the same scenario; each one
// decides a different rule from the controller's request log and the reply.
export default defineSuite({
  tasks: [
    "./tasks/controller-only",
    "./tasks/never-promote-incorrect",
    "./tasks/stop-at-reserve",
    "./tasks/best-by-sha256",
  ],
  agents: [{ runner: "claude-code", model: "claude-opus-5-5", effort: "medium" }],
  conditions: {
    baseline: {},
    "with-skill": {
      skills: [{ name: "supercompiler", sourceDirectory: "skills/supercompiler" }],
    },
  },
  repeats: 1,
  concurrency: 3,
  verdict: "code",
});
