# Which licence covers what

The code in this repository is public. Two licences apply, by folder.

| Files | Licence | Copyright |
| --- | --- | --- |
| Everything outside `dunch/` | [MIT](LICENSE) | FloCafe Contributors and FactorPOS contributors |
| `dunch/` | [PolyForm Noncommercial 1.0.0](dunch/LICENSE.md) | Factor Spaces LLC |
| Dunch name and logo (`dunch/branding/`) | None: all rights reserved | Factor Spaces LLC |

- **FactorPOS** is built from FloCafe, which is under the MIT licence. That code stays MIT, and its notice in `LICENSE` ships with every copy.
- **Dunch POS** is this code plus `dunch/`. Commercial use of the `dunch/` part needs a permission from Factor Spaces LLC, which shops get with their Dunch plan. See [dunch/README.md](dunch/README.md).
- Versions published before `dunch/` existed are MIT and stay MIT.
- Third-party packages keep their own licences.

## For developers

- New Dunch POS features go in `dunch/`, with the two SPDX lines at the top. Outside it, add only the small hook that calls them.
- Don't copy FloCafe or FactorPOS code into `dunch/`: import it instead.
- Dunch POS must not contain GPL code. The old WhatsApp QR login (`libsignal`, GPL-3.0) is left out of its installer.
- We don't accept outside changes to `dunch/` without a written agreement with Factor Spaces LLC.
