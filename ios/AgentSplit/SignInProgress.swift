import Observation

/// The provider whose sign-in runs on the sign-in screen. Only its button shows progress, no button
/// starts a second sign-in, and the state clears when the sign-in ends: Session turns a failure or
/// a timeout (25 seconds without an answer) into a message, so each sign-in returns.
@MainActor @Observable final class SignInProgress {
    private(set) var pending: Api.SignInProvider?
    /// The sign-ins that started, by provider. A sign-in that returns at once can set and clear
    /// `pending` before the screen draws, but it still counts here, so its haptic plays.
    private(set) var attempts: [Api.SignInProvider: Int] = [:]

    /// Runs `signIn` for `provider`, unless a sign-in already runs. Returns false when it did not start.
    @discardableResult func run(_ provider: Api.SignInProvider, _ signIn: @MainActor () async -> Void) async -> Bool {
        guard pending == nil else { return false }
        pending = provider
        attempts[provider, default: 0] += 1
        defer { pending = nil }
        await signIn()
        return true
    }
}
