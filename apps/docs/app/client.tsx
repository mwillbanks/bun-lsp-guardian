import { hydrateRoot } from "react-dom/client";
import { documentPath, Site } from "./site.tsx";

hydrateRoot(document, <Site path={documentPath(window.location.pathname)} />);
