/**
 * Monaco from Atlas's own build. @monaco-editor/react otherwise loads the editor's
 * code from a public CDN at runtime: a third party's script on an admin page, and no
 * editor at all where that CDN can't be reached. Loaded only with the Python editor.
 */
import { loader } from "@monaco-editor/react";
import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker?worker";

// Python needs only the base editor worker (no language service runs in one).
self.MonacoEnvironment = { getWorker: () => new EditorWorker() };
loader.config({ monaco });
