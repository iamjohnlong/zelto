import "@fontsource-variable/inter";
import { render } from "@solidjs/web";
import { App } from "./App";
import "./styles.css";

const root = document.getElementById("app");
if (root) {
  // The build prerenders each page's article into #app (for no-JS readers and crawlers); the app
  // starts from that HTML instead of fetching it again.
  const initialHtml = root.querySelector("article")?.innerHTML ?? "";
  root.textContent = "";
  render(() => <App initialHtml={initialHtml} />, root);
}
