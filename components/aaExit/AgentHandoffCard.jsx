import { useState } from "react";
import { Button, Card, Input, Typography } from "antd";

const { Paragraph, Text } = Typography;

export default function AgentHandoffCard({ text }) {
  const [copyState, setCopyState] = useState("idle");
  const [open, setOpen] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyState("copied");
    } catch {
      // Clipboard access is refused in some in-app browsers: show the text so it
      // can still be selected by hand
      setCopyState("failed");
      setOpen(true);
    }
  };

  return (
    <Card title="Let your AI agent help you">
      <Paragraph type="secondary">
        Not sure what to do? Copy these instructions and paste them into your
        own AI agent (Claude, ChatGPT, Muse and so on). If it can control
        Chrome, it can operate this page for you. If not, it will guide you one
        step at a time.
      </Paragraph>
      <div className="flex items-center gap-2 flex-wrap">
        <Button type="primary" onClick={handleCopy}>
          Copy instructions for my AI agent
        </Button>
        <Button onClick={() => setOpen((current) => !current)}>
          {open ? "Hide instructions" : "Read them first"}
        </Button>
      </div>
      <div aria-live="polite">
        {copyState === "copied" && (
          <Text type="success" className="block mt-2">
            Copied. Now paste it into your AI agent.
          </Text>
        )}
        {copyState === "failed" && (
          <Text type="danger" className="block mt-2">
            Could not copy automatically. Select the text below and copy it.
          </Text>
        )}
      </div>
      {open && (
        <Input.TextArea
          className="mt-3"
          aria-label="Instructions for your AI agent"
          readOnly
          autoSize={{ minRows: 8, maxRows: 20 }}
          value={text}
          onFocus={(event) => event.target.select()}
        />
      )}
      <Paragraph type="secondary" className="text-xs mt-3 mb-0">
        You approve every login and wallet popup yourself. Never give an AI
        agent, or anyone else, your seed phrase or private key.
      </Paragraph>
    </Card>
  );
}
