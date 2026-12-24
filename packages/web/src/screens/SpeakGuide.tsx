/** How to talk to SAM out loud through an AI app that is connected to it. */
export function SpeakGuide() {
  return (
    <details>
      <summary>Speaking with it</summary>
      <p>
        If your AI app has a voice mode, you can ask it about SAM out loud. Whether its voice mode
        can use connected apps is up to that app and your plan there, so try one question first.
      </p>
      <ul>
        <li>
          Say “in SAM” in your question, so it knows where to look: “In SAM, what is overdue?”
        </li>
        <li>
          Ask one thing at a time, with the full name: “In SAM, what did Ann Lee last ask about?”
        </li>
        <li>
          It is asked to answer in one or two sentences. Say “tell me more” for the rest of a list.
        </li>
        <li>
          “Remind me to call Ann tomorrow” does not happen at once: it waits under Approvals for a
          yes. Listen for what it says it asked for, because names are easily misheard.
        </li>
        <li>Others near you can hear the answers.</li>
      </ul>
    </details>
  );
}
