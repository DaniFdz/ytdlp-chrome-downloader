import { useRef } from "react";
import { Button, InputGroup, TextField } from "@heroui/react";
import { LinkIcon } from "./Icons.jsx";

export function LinkBar({
  value,
  error,
  onChange,
  onSubmit,
  onPasteDetected,
}) {
  const inputRef = useRef(null);
  const isInvalid = Boolean(error);

  const handleSubmit = (event) => {
    event.preventDefault();
    const current = inputRef.current ? inputRef.current.value : value;
    onSubmit(current);
  };

  const handleInput = (event) => {
    const inputType =
      event && event.nativeEvent && typeof event.nativeEvent.inputType === "string"
        ? event.nativeEvent.inputType
        : "";
    if (inputType === "insertFromPaste" || inputType === "insertFromPasteAsQuotation") {
      onPasteDetected(() => (inputRef.current ? inputRef.current.value : ""));
    }
  };

  const handlePaste = () => {
    onPasteDetected(() => (inputRef.current ? inputRef.current.value : ""));
  };

  return (
    <section className="flex flex-col gap-1.5" aria-label="Check another video link">
      <form className="flex items-center gap-2" data-role="link-form" noValidate onSubmit={handleSubmit}>
        <TextField
          fullWidth
          isInvalid={isInvalid}
          value={value}
          onChange={onChange}
          aria-label="Video link"
          className="min-w-0 flex-1"
        >
          <InputGroup
            fullWidth
            variant="primary"
            data-invalid={isInvalid ? "true" : undefined}
            className="h-9 min-h-9 rounded-[11px]"
          >
            <InputGroup.Prefix className="border-none pl-2.5 pr-1.5 text-muted">
              <LinkIcon className="size-3.5" />
            </InputGroup.Prefix>
            <InputGroup.Input
              ref={inputRef}
              id="link-input"
              data-testid="link-input"
              type="text"
              inputMode="url"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="Paste a video URL"
              aria-describedby={isInvalid ? "link-error" : undefined}
              aria-invalid={isInvalid ? "true" : undefined}
              onInput={handleInput}
              onPaste={handlePaste}
              className="link-url-input py-1.5 pr-2.5 pl-0.5"
            />
          </InputGroup>
        </TextField>

        <Button
          type="submit"
          variant="outline"
          size="sm"
          data-testid="link-submit"
          className="h-9 shrink-0 rounded-[11px] bg-surface px-3.5 text-[12.5px] font-semibold text-foreground shadow-field hover:bg-surface-hover"
        >
          Check
        </Button>
      </form>

      {isInvalid ? (
        <p
          id="link-error"
          data-testid="link-error"
          role="alert"
          className="m-0 px-0.5 text-[11.5px] leading-[15px] text-danger-soft-foreground [overflow-wrap:anywhere]"
        >
          {error}
        </p>
      ) : null}
    </section>
  );
}
