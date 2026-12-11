// The placement core's public surface (plan internal design notes
// meeting-find.md, "Shared placement core"). The find handler (M9) and the
// RPC leaf runner (M14) import from here.
export {
  placeMeeting,
  type PlacementRequest,
  type PlacementResult,
  type PlacementDeps,
  type PricedSlot,
  type PricedAttendee,
  type PricedOpticalAttendee,
  type PricedCalendarOnlyAttendee,
} from "./place";
export { pricePerson, defaultCalendarFor, type PriceDeps } from "./price";
export { rpcLeafRunner, rpcLeaf, servePersonLeaf, meetingFindFanout, LEAF_RPC_GRACE_MS, type MeetingLeafBinding, type RpcLeafRunnerDeps } from "./leaf-rpc";
export {
  inProcessLeafRunner,
  type LeafRunner,
  type PersonLeafRequest,
  type PersonPricing,
  type PersonRef,
  type PlacementBudget,
  type LeafCandidate,
  type CandidatePricing,
  type CandidateSource,
  type SharedPin,
} from "./leaf-runner";
export {
  classifyParticipants,
  defaultParticipantDeps,
  degradeOnCredentialError,
  isCredentialUnavailable,
  recordAttendeeRead,
  opticalSubjects,
  atLimit,
  MEETING_FIND_ATTENDEE_READ,
  GROUP_MOVE_ATTENDEE_READ,
  ATTENDEE_LIMIT_ACTIONS,
  FIND_REQUESTER_LIMIT_ACTIONS,
  type Participant,
  type OpticalParticipant,
  type CalendarOnlyParticipant,
  type CalendarOnlyReason,
  type ClassifyRequest,
  type ClassifyResult,
  type ParticipantDeps,
} from "./participants";
export {
  policyFor,
  normalisedSum,
  compareSlotScores,
  rankSlots,
  DEFAULT_POLICY_NAME,
  type GroupCostPolicy,
  type PersonTerms,
  type SlotScore,
} from "./policy";
export type { PlacementSubject } from "./grid";
export { SYNTHETIC_TASK_ID } from "./what-if";
