import type { JSX } from "@solidjs/web";
import { Checkbox, CheckboxIndicator } from "@ui-sdk/solid/checkbox";
import { DateInput } from "@ui-sdk/solid/date-input";
import {
  DatePicker,
  DatePickerContent,
  DatePickerInput,
  DatePickerTrigger,
} from "@ui-sdk/solid/date-picker";
import { Field, FieldDescription, FieldError, FieldLabel } from "@ui-sdk/solid/field";
import { Input } from "@ui-sdk/solid/input";
import {
  NumberInput,
  NumberInputControl,
  NumberInputDecrement,
  NumberInputGroup,
  NumberInputIncrement,
} from "@ui-sdk/solid/number-input";
import {
  PasswordInput,
  PasswordInputControl,
  PasswordInputToggle,
} from "@ui-sdk/solid/password-input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/solid/select";
import { Switch, SwitchThumb } from "@ui-sdk/solid/switch";
import { Textarea } from "@ui-sdk/solid/textarea";
import { For, Show } from "solid-js";
import { uiStrings, withLabel } from "./i18n";

/**
 * Labelled form fields. Every control gets an accessible name from its label, which screen
 * readers and the ui-sdk agent bridge both rely on. `error` shows a message from the app (e.g.
 * a server validation error) and marks the field invalid.
 */
interface FieldProps {
  label: string;
  name?: string;
  description?: string;
  error?: string | undefined;
  required?: boolean;
  disabled?: boolean;
}

function FieldShell(props: FieldProps & { children: JSX.Element }) {
  return (
    <Field
      name={props.name}
      disabled={props.disabled}
      invalid={props.error ? true : undefined}
      class="flex flex-col gap-1.5"
    >
      <FieldLabel class="text-[0.8125rem] font-medium text-ink">{props.label}</FieldLabel>
      {props.children}
      {props.description ? (
        <FieldDescription class="text-xs text-muted">{props.description}</FieldDescription>
      ) : null}
      <FieldError class="text-xs text-red-600 dark:text-red-400">
        {(state) => props.error || state.message}
      </FieldError>
    </Field>
  );
}

export function TextField(
  props: FieldProps & {
    value: string;
    onValueChange: (value: string) => void;
    type?: "text" | "email" | "url" | "search";
    placeholder?: string;
    autocomplete?: string;
  },
) {
  return (
    <FieldShell {...props}>
      <Input
        type={props.type ?? "text"}
        value={props.value}
        onValueChange={(value) => props.onValueChange(value)}
        placeholder={props.placeholder}
        autocomplete={props.autocomplete}
        required={props.required}
      />
    </FieldShell>
  );
}

export function PasswordField(
  props: FieldProps & {
    value: string;
    onValueChange: (value: string) => void;
    autocomplete?: "current-password" | "new-password";
  },
) {
  return (
    <FieldShell {...props}>
      <PasswordInput
        value={props.value}
        onValueChange={(value) => props.onValueChange(value)}
        required={props.required}
        autoComplete={props.autocomplete}
      >
        <PasswordInputControl />
        <PasswordInputToggle aria-label={uiStrings().showPassword} />
      </PasswordInput>
    </FieldShell>
  );
}

export function TextAreaField(
  props: FieldProps & { value: string; onValueChange: (value: string) => void; rows?: number },
) {
  return (
    <FieldShell {...props}>
      <Textarea
        value={props.value}
        onValueChange={(value) => props.onValueChange(value)}
        rows={props.rows ?? 4}
        required={props.required}
      />
    </FieldShell>
  );
}

export function NumberField(
  props: FieldProps & {
    value: number | null;
    onValueChange: (value: number | null) => void;
    step?: number;
    /**
     * Takes any decimal. A Number Input snaps a typed value to its step grid, so this gets a
     * step finer than anything typed (19.99 stays 19.99), Shift+arrow moving by 1, and no step
     * buttons, which would move it by that fine step.
     */
    decimal?: boolean;
  },
) {
  return (
    <FieldShell {...props}>
      <NumberInput
        value={props.value}
        onValueChange={(value) => props.onValueChange(value)}
        step={props.decimal ? 1e-9 : props.step}
        largeStep={props.decimal ? 1 : undefined}
        required={props.required}
      >
        <NumberInputGroup>
          <Show when={!props.decimal}>
            <NumberInputDecrement aria-label={withLabel(uiStrings().decrease, props.label)} />
          </Show>
          <NumberInputControl
            class={props.decimal ? "w-full rounded-lg px-3 text-start" : undefined}
          />
          <Show when={!props.decimal}>
            <NumberInputIncrement aria-label={withLabel(uiStrings().increase, props.label)} />
          </Show>
        </NumberInputGroup>
      </NumberInput>
    </FieldShell>
  );
}

export function SwitchField(
  props: FieldProps & { checked: boolean; onCheckedChange: (checked: boolean) => void },
) {
  return (
    <Field
      name={props.name}
      disabled={props.disabled}
      class="flex-row items-center justify-between gap-3 text-sm"
    >
      {/* ui-sdk's field is a column; this one is a row: text on the left, the switch on the right. */}
      <span class="flex min-w-0 flex-col items-start text-start">
        <FieldLabel class="font-medium">{props.label}</FieldLabel>
        {props.description ? (
          <FieldDescription class="text-xs text-muted">{props.description}</FieldDescription>
        ) : null}
      </span>
      <Switch checked={props.checked} onCheckedChange={(checked) => props.onCheckedChange(checked)}>
        <SwitchThumb />
      </Switch>
    </Field>
  );
}

export interface Option {
  value: string;
  label: string;
}

export function SelectField(
  props: FieldProps & {
    options: readonly Option[];
    value: string | null;
    onValueChange: (value: string | null) => void;
    placeholder?: string;
  },
) {
  return (
    <FieldShell {...props}>
      <Select<string>
        items={[...props.options]}
        value={props.value}
        onValueChange={(value) => props.onValueChange(value as string | null)}
        placeholder={props.placeholder ?? uiStrings().choose}
        itemToLabel={(value) => props.options.find((o) => o.value === value)?.label ?? value}
        required={props.required}
      >
        <SelectTrigger>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <For each={props.options}>
            {(option) => <SelectItem value={option.value}>{option.label}</SelectItem>}
          </For>
        </SelectContent>
      </Select>
    </FieldShell>
  );
}

export function MultiSelectField(
  props: FieldProps & {
    options: readonly Option[];
    value: string[];
    onValueChange: (value: string[]) => void;
    placeholder?: string;
  },
) {
  return (
    <FieldShell {...props}>
      <Select<string>
        multiple
        items={[...props.options]}
        value={props.value}
        onValueChange={(value) => props.onValueChange((value as string[] | null) ?? [])}
        placeholder={props.placeholder ?? uiStrings().choose}
        itemToLabel={(value) => props.options.find((o) => o.value === value)?.label ?? value}
      >
        <SelectTrigger
          title={
            props.value
              .map((value) => props.options.find((o) => o.value === value)?.label ?? value)
              .join(", ") || undefined
          }
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <For each={props.options}>
            {(option) => <SelectItem value={option.value}>{option.label}</SelectItem>}
          </For>
        </SelectContent>
      </Select>
    </FieldShell>
  );
}

/** A date as `YYYY-MM-DD`, typed or picked from a calendar. */
export function DateField(
  props: FieldProps & { value: string | null; onValueChange: (value: string | null) => void },
) {
  return (
    <FieldShell {...props}>
      <DatePicker
        value={props.value}
        onValueChange={(value) => props.onValueChange(typeof value === "string" ? value : null)}
        required={props.required}
      >
        <div class="flex items-center">
          <DatePickerInput />
          <DatePickerTrigger aria-label={withLabel(uiStrings().chooseLabel, props.label)} />
        </div>
        {/* Empty, it renders the calendar the trigger opens. */}
        <DatePickerContent />
      </DatePicker>
    </FieldShell>
  );
}

/**
 * A UTC date-time as ISO-8601 with a `Z` suffix. The input edits local wall-clock time
 * (`YYYY-MM-DDTHH:mm`) and converts at the boundary.
 */
export function DateTimeField(
  props: FieldProps & { value: string | null; onValueChange: (value: string | null) => void },
) {
  const local = () => (props.value ? toLocalInput(props.value) : null);
  return (
    <FieldShell {...props}>
      <DateInput
        granularity="minute"
        value={local()}
        onValueChange={(value) => props.onValueChange(value ? new Date(value).toISOString() : null)}
        required={props.required}
      />
    </FieldShell>
  );
}

function toLocalInput(iso: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** A checkbox named by `label` alone, for rows and table headers. */
export function CheckboxControl(props: {
  label: string;
  checked: boolean | "indeterminate";
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <Checkbox
      aria-label={props.label}
      checked={props.checked}
      disabled={props.disabled}
      onCheckedChange={(checked) => props.onCheckedChange(checked === true)}
    >
      <CheckboxIndicator>
        {(state) => (
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="3"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <path d={state.indeterminate ? "M5 12h14" : "M20 6 9 17l-5-5"} />
          </svg>
        )}
      </CheckboxIndicator>
    </Checkbox>
  );
}
