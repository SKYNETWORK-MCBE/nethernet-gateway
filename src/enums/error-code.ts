/**
 * The NetherNet session error codes. BDS can answer a join with one of these numbers as the whole
 * body of a `200` response, in place of the SDP answer.
 *
 * Codes 0 to 37 are listed by go-nethernet, and 38 to 40 only by LeviLamina:
 * - https://github.com/df-mc/go-nethernet/blob/0bc476b7a75838bdbf2654e986dd7faa3d6cd58d/signal.go#L239-L280
 * - https://github.com/LiteLDev/LeviLamina/blob/b44d7960f5b9b0a4e431089cc9a557f90bf386f8/src/common/common/mc/deps/nether_net/ESessionError.h
 */
export enum NetherNetErrorCode {
  None = 0,
  DestinationNotLoggedIn = 1,
  NegotiationTimeout = 2,
  WrongTransportVersion = 3,
  FailedToCreatePeerConnection = 4,
  Ice = 5,
  ConnectRequest = 6,
  ConnectResponse = 7,
  CandidateAdd = 8,
  InactivityTimeout = 9,
  FailedToCreateOffer = 10,
  FailedToCreateAnswer = 11,
  FailedToSetLocalDescription = 12,
  FailedToSetRemoteDescription = 13,
  NegotiationTimeoutWaitingForResponse = 14,
  NegotiationTimeoutWaitingForAccept = 15,
  IncomingConnectionIgnored = 16,
  SignalingParsingFailure = 17,
  SignalingUnknownError = 18,
  SignalingUnicastMessageDeliveryFailed = 19,
  SignalingBroadcastDeliveryFailed = 20,
  SignalingMessageDeliveryFailed = 21,
  SignalingTurnAuthFailed = 22,
  SignalingFallbackToBestEffortDelivery = 23,
  NoSignalingChannel = 24,
  NotLoggedIn = 25,
  SignalingFailedToSend = 26,
  RelayServerConfigurationResultFailure = 27,
  RelayServerConfigurationResultParsingErrorNoUrls = 28,
  RelayServerConfigurationResultParsingErrorNoCreds = 29,
  RelayServerConfigurationResultParsingErrorNoServers = 30,
  RelayServerConfigurationResultParsingErrorNoExpiration = 31,
  DataChannelClosed = 32,
  InternalErrorJsonSerialization = 33,
  InvalidArgument = 34,
  GenericFailure = 35,
  FailedToCreateIdentityAssertion = 36,
  /** The identity assertion of the offer is missing or failed verification. */
  IdentityNotAllowed = 37,
  NotAuthenticated = 38,
  NotAllowed = 39,
  ServerFull = 40,
}
