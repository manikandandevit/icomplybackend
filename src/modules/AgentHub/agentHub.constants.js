/**
 * Agent types implemented in code. An agent saved in Agent Hub is linked to its
 * code through `key` (stored as sa_agents.agent_type).
 */
export const AGENT_TYPES = [
  {
    key: "hr-buddy",
    label: "HR Buddy",
    description: "WhatsApp assistant for employees: My Profile, Leave, Payslip and Holidays.",
  },
  {
    key: "payroll-autopilot",
    label: "Payroll Autopilot",
    description: "Runs payroll automatically on a set date once no OT, regularization or leave requests are pending.",
  },
];

export const isKnownAgentType = (key) => AGENT_TYPES.some((t) => t.key === key);
export const agentTypeLabel = (key) => AGENT_TYPES.find((t) => t.key === key)?.label || key;
