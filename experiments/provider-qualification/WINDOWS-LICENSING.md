# Windows guest licensing for a disconnected qualification lab

13 December 2026 · Research for Muse M1-A · Applies to the [powered-off procedure](README.md) and [setup proposal](WINDOWS-SETUP.md)

**Keep the lab off.** I found no Microsoft-supported way to complete both initial setup and activation of the supplied Windows 11 Enterprise 26H2 Evaluation with no network adapter. Whether the portal would issue a Confirmation ID for this image remains unknown. Nothing in this assessment changes a gate or authorizes a boot.

## Cost and decision record

**M1-A is blocked on Windows guest licensing.** Retain the existing powered-off VirtualBox lab. No option below has been confirmed for this owner, this use and fully disconnected provisioning. No spending is authorized.

US reference prices checked 13 December 2026, in USD before applicable tax. These are budget references for one user or one license. No checkout, entitlement lookup or quote was requested. Recheck terms and pricing at resumption.

| Route | Additional license cost | What must be confirmed |
| --- | --- | --- |
| [Supplied 90-day Evaluation](https://www.microsoft.com/en-us/evalcenter/evaluate-windows-11-enterprise) | $0 for an eligible evaluation | Blocked pending written guidance on scope, offline setup, activation and rebuilds. The 90 days do not imply permission to run unactivated. |
| Existing Windows dev/test or guest entitlement | $0 additional **only if already covered** | Verify valid coverage for the operator, host, VM, test purpose and permitted activation count. No assumption of spare rights from Windows Home. |
| [Full Windows 11 Pro retail download](https://www.microsoft.com/en-us/d/windows-11-pro/dg7gmgf0d8h4) | $199.99 once | Separate guest license candidate only. Confirm supported offline deployment and activation for the intended use before considering any purchase. Personal-use setup requires connectivity. |
| [Commercial Enterprise](https://www.microsoft.com/en-us/licensing/product-licensing/windows) or Enterprise LTSC 2024 | Agreement-specific quote if existing rights are insufficient | Verify local VM rights, qualifying base OS, appropriate media and offline activation. Include any required base license in a quote. No universal price verified for this configuration. |
| Visual Studio Standard with Windows development/test benefits | New annual subscription per user, [Professional $1,199](https://www.microsoft.com/en-us/d/visual-studio-professional-subscription/dg7gmgf0dst3/0001) or [Enterprise $5,999](https://www.microsoft.com/en-us/d/visual-studio-enterprise-subscription/dg7gmgf0dst4/0001) | [Microsoft's benefit comparison](https://visualstudio.microsoft.com/vs/pricing/?tab=paid-subscriptions) distinguishes Standard from monthly subscriptions. Verify the specific non-evaluation Windows benefit, local deployment and activation first. These prices are for subscriptions, not standalone Windows licenses. |

## Microsoft clarification

The published evaluation instructions and activation channel list above do not establish an offline exception. A [Microsoft Q&A moderator](https://learn.microsoft.com/en-us/answers/questions/6051236/licensing-clarification-request-windows-11-enterpr) explains that the forum cannot grant written licensing assurance. [Microsoft Support](https://support.microsoft.com/en-us/contactus) prompts for sign-in and directs eligible business administrators to the admin center. No sign-in, public post, support submission or paid incident occurred. No case is pending. The owner handles any sign-in. Use only a no-cost route and stop if a fee is required.

### Draft for Microsoft Windows licensing and activation support

> Can you confirm in writing whether Windows 11 Enterprise 26H2 Evaluation x64 en-US, build 26300.9457 (EnterpriseEval), may be used in one disposable VirtualBox VM to assess Windows compatibility with a development tool using synthetic data? Please address the limited-use restrictions in sections 14.d and 14.d(ii), including whether work associated with software development for potential commercial use is eligible.
>
> The guest must have no network adapter from first boot through disposal. Do you support completing initial setup with only guest-local accounts on this exact edition? If so, please cite the supported procedure and explain how it satisfies the Evaluation Center's PC sign-in requirement.
>
> For this keyless Evaluation channel specifically, can the owner use the Product Activation Portal on a separate connected device to exchange an Installation ID for a Confirmation ID, with no guest connectivity? Please confirm the activation requirement, when the evaluation period starts, and the permitted use of clean checkpoint restores or replacement installs within the original period without extending it. Please cite the applicable terms and technical documentation.

Keep licensing and activation identifiers, names, logs, private paths and project material out of this inquiry. Record only a sanitized determination and its scope. An affirmative response about activation alone leaves the other requirements open.

## Evidence for this image

- **Published instructions.** The [Evaluation Center](https://www.microsoft.com/en-us/evalcenter/evaluate-windows-11-enterprise) identifies 26H2 and a 90-day evaluation. Its [download page](https://www.microsoft.com/en-us/evalcenter/download-windows-11-enterprise) also requires Microsoft account sign-in on the PC. Registration elsewhere does not establish that. Microsoft describes a keyless activation prompt and hourly shutdown if activation fails or the evaluation expires. That consequence grants no unactivated testing period. [Unattended setup](https://learn.microsoft.com/en-us/windows-hardware/customize/desktop/automate-oobe?view=windows-11) and [local account creation](https://learn.microsoft.com/en-us/windows-hardware/customize/desktop/unattend/microsoft-windows-shell-setup-useraccounts-localaccounts-localaccount) are documented deployment features. Neither establishes an exception for this edition.
- **Local inspection.** Rechecked the [published ISO digest](https://support.microsoft.com/en-us/servicing/os/windows/docs/2026/09/verify-the-authenticity-of-a-windows-11-enterprise-evaluation-iso-file) against the x64 US English image, build 26300.9457. Examined index 1 of `sources/install.wim` without mounting or applying the image. The Windows imaging API listed the paths but refused extraction with error 1314. A separate in-memory archive read verified the metadata and license resources against the WIM hashes. Both April 2024 license files below are 128,342 bytes with SHA-256 `6b5d4b32236a921bacdefe19852ec0699ca2eacd72d4e57f50a2de06ede21c8e`. Temporary image copies were removed.
  - `Windows/System32/en-US/Licenses/Eval/EnterpriseEval/license.rtf`
  - `Windows/System32/Licenses/neutral/Eval/EnterpriseEval/license.rtf`
- **Terms to check with Microsoft.** Section 2.d(iv) describes one physical or virtual instance. Section 5 requires proper licensing and activation and mentions manual Internet or telephone activation. It does not promise portal acceptance. Section 14.d restricts limited-use editions, including commercial, nonprofit and revenue-generating activities. Section 14.d(ii) excludes resale, live use and use beyond the evaluation period. Establish eligibility for the intended development activity and any rebuilds separately. No extra guest right follows from the host license.
- **Independent review.** Claude Code reviewed the public sources independently and withdrew its earlier local-account suggestion for this evaluation. It found no documented end-to-end offline route. It did not inspect the embedded terms or test activation. No guest, account, portal submission or Windows activation was exercised in this investigation.

## What the Product Activation Portal does

[Microsoft Support](https://support.microsoft.com/en-us/windows/activation/activate-microsoft-perpetual-products-using-the-product-activation-portal) describes perpetual products in retail, OEM and volume/CSP channels. The service replaced automated telephone activation in December 2025. Evaluation is neither listed nor expressly excluded. The ISO filename's OEMRET text, Windows version and presence of an activation tool cannot settle eligibility.

For an **eligible, separately licensed installation** the [Windows 11 procedure](https://support.microsoft.com/en-us/windows/activation/activate-windows-online-or-offline-using-installation-and-confirmation-id) supports this separation of duties, subject to approval of the media and trial.

1. Finish supported offline setup first. In the guest, Windows Activation settings under Automated Help or `slmgr /dti` can display an Installation ID. The older SLUI flow may be unavailable on recent builds.
2. The owner alone would sign into Microsoft's portal on a separate online device, complete verification, select Windows 11 and manually enter that ID. This discloses activation information to Microsoft. The guest remains disconnected.
3. If Microsoft returns a Confirmation ID, the owner would enter it in guest Activation settings and check activation status. Microsoft also documents `/atp` and `/dli`. Prefer the UI to avoid IDs in command history. Stop if unsupported or denied. Never record IDs, keys or account details in chat, scripts, logs, screenshots or evidence. Sign-in on the portal cannot complete a separate guest sign-in requirement.

## Licensed alternatives in priority order

| Candidate | Evidence and remaining gate |
| --- | --- |
| Existing Visual Studio subscription with Windows dev/test rights | [Licensing guidance](https://www.microsoft.com/licensing/guidance/Visual-Studio) and [key types](https://learn.microsoft.com/en-us/visualstudio/subscriptions/product-keys) support checking for non-evaluation client media for licensed participants. Confirm the exact benefit, permitted use, offline setup, activation channel and rebuild allowance. A subscription name alone is insufficient. |
| Existing non-evaluation Windows 11 Enterprise x64 or Enterprise LTSC 2024 with an authorized MAK | Check [local virtualization and qualifying OS terms](https://www.microsoft.com/licensing/terms/en-US/product/WindowsDesktopOperatingSystem/all) for this Home host, the actual agreement, permitted activation count and portal eligibility. [LTSC 2024](https://learn.microsoft.com/en-us/lifecycle/products/windows-11-enterprise-ltsc-2024) would establish results only for that build. A key alone does not license a VM. Never use a production key. |
| Separate full Windows 11 Pro retail license for eligible organizational use | Verify VM rights and a supported local deployment for the exact build before considering it. [Home and Pro for personal use](https://www.microsoft.com/en-us/windows/windows-11-specifications) require internet and account sign-in at setup. A purchase would not resolve this uncertainty. |
| Other activation mechanisms and Server | [VAMT](https://learn.microsoft.com/en-us/windows/deployment/volume-activation/proxy-activation-vamt) documents isolated proxy activation with eligible keys, two installations and removable data exchange. That conflicts with the lab's console-only output. [KMS](https://learn.microsoft.com/en-us/windows/deployment/volume-activation/activate-windows-clients-vamt) requires host contact. [Server 2025 Evaluation](https://www.microsoft.com/en-us/evalcenter/evaluate-windows-server-2025) calls for Internet activation within ten days. That deadline establishes neither offline permission nor Windows client behavior. |

[Meta documents Windows support](https://dev.meta.ai/docs/muse-code). Qualify the exact Windows client build and pinned x64 Muse versions only. Any replacement image needs independent provenance checks, a newly reviewed setup digest in the [guard](guard.ps1), and the existing cold inspection, capacity, admission and checkpoint gates. Keep one VM, zero NICs, no shared folders, no clipboard, no production data and no guest sign-in. Do not use snapshots to reset time or licensing.

**Decision needed before proceeding.** Identify an existing qualifying entitlement by type only, or obtain written Microsoft confirmation for this exact evaluation covering permitted use, zero-NIC local setup and portal eligibility. No new license, authentication, activation attempt, alternate install media or networking is authorized by this note.
