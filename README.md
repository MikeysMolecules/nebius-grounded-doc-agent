# nebius-grounded-doc-agent

This tool reads an invoice, certificate, or form and pulls out its fields, and for every field it shows the exact spot on the page where the value came from plus a verdict saying whether the value is really there. You can try it offline with no account and no key, and when you add a Nebius Token Factory key it asks the NVIDIA Nemotron vision model to do the reading.

## Give This to Your AI Coding Bot

```
Open the folder nebius-grounded-doc-agent. Run "node bin/nebius-grounded-doc-agent.mjs demo" and read the report. Then open demo/index.html in a browser and look at the highlighted evidence on each page. Do not add a key, upload files, or publish anything unless I ask. Tell me, for each document, which fields are VERIFIED, NEEDS REVIEW, or UNGROUNDED, and why.
```

## Why it exists

Document extraction mistakes are costly and hard to spot, because a wrong total or a made up purchase order looks just like a right one. This tool attaches proof to every extracted field, so a reviewer only spends time on the fields that are flagged.

## What every field gets

* The extracted value and the model confidence.
* The page number and a normalized bounding box written as [x, y, w, h].
* A visual evidence crop, stored as a small SVG picture of the area around the source line, with a pixel box.
* The exact source snippet from the document.
* A verification verdict: VERIFIED, NEEDS_REVIEW, or UNGROUNDED.
* A tamper evident SHA 256 receipt seal over the whole receipt. The verify command checks it offline.

Verdict rules:

* VERIFIED means the value was found in the document text at the cited line, and the snippet, page, box, and confidence all agree.
* NEEDS_REVIEW means the value was found, but the proof is weak or inconsistent, for example a snippet that does not match, a low confidence, or a model reply that was cut off.
* UNGROUNDED means the value does not appear in the document at all.

## Try it offline

```
node bin/nebius-grounded-doc-agent.mjs demo
node bin/nebius-grounded-doc-agent.mjs extract fixtures/sample_invoice.pdf
node bin/nebius-grounded-doc-agent.mjs extract fixtures/sample_invoice.pdf --json --out receipt.json
node bin/nebius-grounded-doc-agent.mjs verify receipt.json
```

Offline mode never calls the network. If a document has a recorded model reply next to it, named like `sample_invoice.replay.json`, the tool uses that recorded reply. Otherwise it reads labeled lines such as "Total: 12.00" straight from the text layer. The sample documents in `fixtures/` are synthetic.

Open `demo/index.html` in a browser to see the Evidence Receipt viewer. It is one static file with no outside scripts, fonts, or servers.

## Live mode with Nebius Token Factory

```
export NEBIUS_API_KEY=your_key_here
node bin/nebius-grounded-doc-agent.mjs extract path/to/invoice.pdf --mode live
```

Live mode calls `https://api.tokenfactory.nebius.com/v1/` directly with the model `nvidia/Nemotron-3.5-Super-VL`. It never goes through a third party proxy or router. Images are sent to the model as pictures. PDF and text files are sent as their extracted text.

Some reasoning models can answer with HTTP 200 and an empty final answer when the token budget runs out while the model is still thinking, with the partial text under "reasoning". This tool detects that case, reports TRUNCATED_REASONING or EMPTY_CONTENT, retries a bounded number of times with a larger budget, and if there is still no answer it falls back to offline reading and marks every field for review. It never returns blank fields as if they were a success.

## Inputs

PDF files with a text layer, plain text files, layout JSON files, and PNG or JPEG images. An image is checked against a layout sidecar named like `scan.layout.json` when one is present. Without a text layer, image fields are marked NEEDS_REVIEW because there is nothing local to check them against.

## Exit codes

* 0 means every field is verified.
* 1 means there are ungrounded or needs review findings at or above the chosen level. Change the level with `--fail-on ungrounded` or `--fail-on never`.
* 2 means the arguments were invalid or the input could not be read.

## Safety guards

* The API address is locked to the Nebius Token Factory host over https. Plain http, IP addresses, private and metadata addresses, other hosts, and redirects are refused. A loopback address is allowed only for local mock tests with an explicit option.
* The viewer writes all receipt values with safe DOM text APIs, so document text cannot inject markup or script.
* File and folder names are escaped before they are printed, so they cannot send control codes to your terminal.
* Symbolic links are skipped, files larger than 20 MB are refused, and a folder that could only be partly read is reported with complete set to false.
* The key is read from the environment and is never printed.

## Use as a library

```
import { processPath, verifyReceipt } from "nebius-grounded-doc-agent";

const report = await processPath("./fixtures/sample_invoice.pdf");
console.log(verifyReceipt(report.receipts[0]));
```

## Limits

The PDF reader handles common text based PDFs, including compressed streams. Scanned PDFs without a text layer cannot be checked offline. Offline replay uses recorded replies and is meant for demos and tests. Live accuracy depends on the model.

## Tests

```
node --test test/agent.test.mjs
```

## License

MIT. See LICENSE.
