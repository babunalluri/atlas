import { notFound } from "@/lib/router";

/** Agents are not publicly callable — use team or workflow hosted chat. */
export default function CustomerChatPage() {
  notFound();
}
