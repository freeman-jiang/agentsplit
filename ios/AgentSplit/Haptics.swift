import SwiftUI

/// The moments the app marks with a haptic, and the one feedback each plays.
/// A haptic follows a change of state, never the tap itself: a save plays only
/// its outcome. Toggles and menu pickers play the system's own feedback, so
/// they get none from here.
enum Haptic: Equatable {
    /// A sign-in starts, or a sheet for a main task opens.
    case start
    /// A discrete choice changes: a tab, a payer mode, a person in or out of a split.
    case choice
    /// A save, a delete or a new group went through.
    case success
    /// A save met a newer version of the entry.
    case warning
    /// A save, a delete or a sign-in failed, or the form has fields to fix.
    case failure

    var feedback: SensoryFeedback {
        switch self {
        case .start: .impact(weight: .light)
        case .choice: .selection
        case .success: .success
        case .warning: .warning
        case .failure: .error
        }
    }

    /// The outcome of a write that failed: a conflict warns, any other failure fails.
    static func of(_ failure: Failure?) -> Haptic { failure?.kind == .conflict ? .warning : .failure }

    /// The outcome of an entry save: `nil` is a failed save, which `failure` describes.
    static func of(_ outcome: EntryWrite.Outcome?, failure: Failure?) -> Haptic { outcome == nil ? of(failure) : .success }

    /// The outcome of any other write: no error went through, and an error that is not a `Failure` fails.
    static func of(error: (any Error)?) -> Haptic { error.map { of($0 as? Failure) } ?? .success }
}

/// One haptic that a screen reported. Each report counts up, so the same haptic twice plays twice.
struct HapticEvent: Equatable {
    let haptic: Haptic
    let count: Int

    /// The report after `previous`.
    static func after(_ previous: HapticEvent?, _ haptic: Haptic) -> HapticEvent { HapticEvent(haptic: haptic, count: (previous?.count ?? 0) + 1) }
}

/// The haptics that screens report, for the root view to play. Root owns it above the
/// signed-in screens, so an outcome that ends the session (an account deletion) still plays.
@MainActor @Observable final class Feedback {
    private(set) var event: HapticEvent?

    func feel(_ haptic: Haptic) { event = .after(event, haptic) }
}

extension View {
    /// Plays `haptic` when `trigger` changes and `when` holds, on a screen that stays open.
    func haptic<T: Equatable>(_ haptic: Haptic, trigger: T, when: @escaping (_ old: T, _ new: T) -> Bool = { _, _ in true }) -> some View {
        sensoryFeedback(haptic.feedback, trigger: trigger, condition: when)
    }

    /// Plays each haptic that a screen reports (Feedback.feel). The root view has it,
    /// so an editor that closes on its save still gets its outcome.
    func plays(_ event: HapticEvent?) -> some View {
        sensoryFeedback(trigger: event) { _, new in new?.haptic.feedback }
    }
}
