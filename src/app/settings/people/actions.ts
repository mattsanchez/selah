"use server";

import { revalidatePath } from "next/cache";

import { ownerDb } from "@/db/app";
import { requireInstallOwner } from "@/lib/auth/owner";
import { publicUrl, signInProviderName, socialSignIn } from "@/lib/env";
import { inviteLink } from "@/lib/identity/invite-code";
import type { InviteField } from "@/lib/identity/invites";
import { inviteMember, revokeInvite, setMemberDisabled } from "@/lib/people";

// The People page's actions. Each one checks for the install's owner here,
// and the database checks again in each selah.people_* function, as the
// signed-in owner's viewer role: see drizzle/0017_people_admin.sql. Nothing
// here logs what it was given or made.

const PATH = "/settings/people";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type InviteFormState = {
  errors?: Partial<Record<InviteField, string>>;
  formError?: string;
  // What was typed, to refill the form after an error.
  values?: { email: string; handle: string; days: string };
  // The new invite, in this answer alone: it is in no page, and is not shown again.
  created?: { link: string; email: string; expiresAt: string; provider: string };
};

const text = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
};

export async function createInviteAction(_: InviteFormState, form: FormData): Promise<InviteFormState> {
  const owner = await requireInstallOwner(PATH);
  const values = { email: text(form, "email"), handle: text(form, "handle"), days: text(form, "days") };
  const social = socialSignIn();
  const origin = publicUrl();
  if (!social || !origin) return { values, formError: "Invites are for a hosted install's sign-in, which this one does not have." };

  const result = await inviteMember(ownerDb(owner), social, {
    email: values.email,
    handle: values.handle,
    days: Number(values.days),
  });
  if (!result.ok) return { values, errors: result.errors };
  revalidatePath(PATH);
  return {
    created: {
      link: inviteLink(origin, result.code),
      email: result.email,
      expiresAt: result.expiresAt.toISOString(),
      provider: signInProviderName(social.provider),
    },
  };
}

export async function revokeInviteAction(form: FormData): Promise<void> {
  const owner = await requireInstallOwner(PATH);
  const id = text(form, "id");
  // One already accepted or revoked is left as it is; the page shows which.
  if (UUID.test(id)) await revokeInvite(ownerDb(owner), id);
  revalidatePath(PATH);
}

export async function setDisabledAction(form: FormData): Promise<void> {
  const owner = await requireInstallOwner(PATH);
  const id = text(form, "id");
  const disabled = text(form, "disabled");
  if (UUID.test(id) && (disabled === "true" || disabled === "false")) {
    // Only a member: the database refuses the owner, whoever asks.
    await setMemberDisabled(ownerDb(owner), id, disabled === "true");
  }
  revalidatePath(PATH);
}
