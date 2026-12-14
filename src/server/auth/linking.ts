// How a sign-in identity (Google, Apple) joins an account: the one place for
// the linking rules, which auth.ts passes to Better Auth. AUTH.md ("Linking")
// states them to people. A different owner decision changes this module only.
//
// - Without Apple, linking stays off, as before Apple: a second identity with
//   the same email is refused, and Settings offers nothing to link.
// - With Apple, a provider email that the provider marks verified, and that
//   equals the email of an existing verified account, links to that account at
//   sign-in. An Apple relay address matches no existing account, so it makes a new one.
// - No provider is trusted by name. Better Auth skips the verified check for a
//   trusted provider, so an unverified address could take over an account.
// - A signed-in person can link an identity with another email from Settings
//   (/link-social, which needs the session). Sign-in never does that.
// - A link never changes the account's name or email.
// - A token without an email makes no account (Better Auth refuses it), and
//   the app never invents an address for one.

const LINKING_ON = {
  enabled: true,
  disableImplicitLinking: false,
  trustedProviders: [] as string[],
  allowDifferentEmails: true,
  updateUserInfoOnLink: false,
  requireLocalEmailVerified: true,
} as const

/** Better Auth's `account.accountLinking` for a server with or without Apple sign-in. */
export function accountLinking(data: { readonly apple: boolean }) {
  return data.apple ? LINKING_ON : ({ enabled: false } as const)
}
