# tendwise.com.au

The public marketing site for Tendwise: a plain static site (HTML, one CSS file, a little JS), no framework.

- `src/*.html` pages, with `<!-- header -->` and `<!-- footer -->` where the shared parts go
- `parts/` the shared header, footer and logo (`logo.svg`, also used as the favicon)
- The product name is set once, as `BRAND` at the top of `build.mjs`; pages say `{{BRAND}}`.
- `styles.css` all the styling. Colours, radius and width are CSS variables at the top, so a restyle starts there.
- `form.js` the demo request form. With `data-endpoint` empty on the form it opens the visitor's email app; set it to a URL that accepts JSON to post instead.
- `node website/build.mjs` writes the finished site to `website/dist/` (not committed). Upload `dist/` to hosting.

Privacy policy and terms are drafts and must be reviewed by a lawyer before the first paying clinic. `email.html` describes email use and unsubscribing, which AWS SES production access asks for.

No health outcome claims anywhere on the site (AHPRA).

## Hosting

S3 (private, Sydney) + CloudFront + ACM in the Clinic CRM AWS account. `website/aws-setup.sh` created it (one-off, re-runnable). To publish changes, in AWS CloudShell: clone the repo, then `bash website/deploy.sh`.
