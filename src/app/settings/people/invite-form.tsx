"use client";

import { useActionState } from "react";

import { CopyField } from "@/components/ui/copy-field";
import { Field, FormMessage, SelectField } from "@/components/ui/field";
import { SubmitButton } from "@/components/ui/submit-button";

import { createInviteAction, type InviteFormState } from "./actions";

type InviteFormProps = {
  provider: string;
  dayChoices: readonly number[];
  defaultDays: number;
};

const when = (iso: string) =>
  new Date(iso).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" });

// "Invite someone": a member's invite, and its link, shown once.
export function InviteForm({ provider, dayChoices, defaultDays }: InviteFormProps) {
  const [state, action] = useActionState<InviteFormState, FormData>(createInviteAction, {});
  const { errors = {}, values, created } = state;

  return (
    <div className="space-y-6">
      {created && (
        <div data-invite-created className="space-y-3 rounded-md border border-stone-300 p-4 dark:border-stone-700">
          <FormMessage kind="success">Invite made for {created.email}.</FormMessage>
          <CopyField label="Invite link" name="inviteLink" value={created.link} />
          <p className="text-sm text-stone-600 dark:text-stone-400">
            Selah sends no email: copy the link and send it to them yourself. It is shown only now, and works once, for
            whoever signs in with {created.provider} as {created.email}, until {when(created.expiresAt)}. To send a
            new one, invite them again: that replaces this link.
          </p>
        </div>
      )}

      <form action={action} className="space-y-5">
        {state.formError && <FormMessage kind="error">{state.formError}</FormMessage>}
        <Field
          label="Email address"
          name="email"
          type="email"
          required
          autoComplete="off"
          defaultValue={values?.email}
          error={errors.email}
          hint={`The address they sign in to ${provider} with, verified there.`}
        />
        <Field
          label="Handle"
          name="handle"
          type="text"
          required
          maxLength={31}
          autoCapitalize="off"
          autoComplete="off"
          spellCheck={false}
          defaultValue={values?.handle}
          error={errors.handle}
          hint="What others type to share their writing with them, like ana. It cannot be changed later."
        />
        <SelectField
          label="Link works for"
          name="days"
          defaultValue={values?.days ?? String(defaultDays)}
          error={errors.days}
          hint="After this the link no longer works, and you can make a new one."
        >
          {dayChoices.map((days) => (
            <option key={days} value={days}>
              {days === 1 ? "1 day" : `${days} days`}
            </option>
          ))}
        </SelectField>
        <SubmitButton>Make invite link</SubmitButton>
      </form>
    </div>
  );
}
